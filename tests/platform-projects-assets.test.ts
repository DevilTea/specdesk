import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { createApp, createRouter, eventHandler, toWebHandler } from 'h3'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { assetDigest } from '../src/domain/assets'
import type { WorkspaceManifest } from '../src/domain/workspace/schema'
import { MCP_TOOLS, type McpCallContext, type McpServices } from '../src/mcp/tools'
import { resourceJsonBytes, type FileNativePersistence } from '../src/persistence/file-native'
import { AccountService } from '../src/platform/accounts/service'
import { ApprovalStore } from '../src/platform/change-sets/approvals'
import { MergeError } from '../src/platform/change-sets/merge'
import { ChangeSetError, ChangeSetStore } from '../src/platform/change-sets/store'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest } from '../src/platform/database/migrator'
import { ProjectError, ProjectService, type ProjectActor } from '../src/platform/projects/service'
import { DAY_MS, TokenService } from '../src/platform/projects/tokens'
import { ProjectRepositoryStore } from '../src/platform/repositories/store'
import { SecretKeyring } from '../src/platform/secret-key'
import { LastValidSettingsStore } from '../src/platform/workspace/last-valid-settings'
import { getAssetContentForHttp } from '../src/server/assets-http'
import { createApprovalService, workspaceApprovalRules } from '../src/server/projects/approvals'
import { AssetError, createAssetService, type AssetReferenceSource, type AssetService } from '../src/server/projects/assets'
import { createChangeSetService, type ChangeSetService } from '../src/server/projects/change-sets'
import { createDatabaseProjectLookup } from '../src/server/projects/database-lookup'
import { createProjectFetcher } from '../src/server/projects/fetcher'
import { createProjectGitLock } from '../src/server/projects/git-lock'
import { projectDataLayout } from '../src/server/projects/layout'
import { createMergeService, type MergeService } from '../src/server/projects/merge'
import { createProjectRuntimeRegistry } from '../src/server/projects/registry'
import { createWorkspaceSettingsService, type WorkspaceSettingsService } from '../src/server/projects/workspace-settings'
import { createProjectWriteGate } from '../src/server/projects/write-gate'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { createBareRepository, createG0Project, type BareRepository } from './support/g0'
import { git, makeDirectoryOutsideGit } from './support/git'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（P1-07，docs/plan/phase-1.md）：
// - 只有 `topic.write` 的 token 也能上傳（D154：有任何一個內容分類的撰寫權限就能寫）；
// - 替換後同一個 ID 的內容更新（20 §8）；
// - 沒有引用的 Asset 出現在清單裡（D115）；
// - 只改 Asset 的變更集 0 位核准就能 merge，仍然要「merge 變更集」權限；引用 Asset 的節點照常需要核准（D249）——第 1 階段還沒有能
//   引用 Asset 的節點，這裡用同一個變更集裡的另一個分類（Workspace 配置）代表「其他資源照常需要核准」；
// - 超過大小上限的上傳被拒（D249，平台設定）。
// 不變量：22 §2.1「對不到分類的檔案沒有人能核准」只對 Asset 的檔案開例外，`assets/` 底下的其他檔案照樣 fail closed；D58 軟刪除；
// D176 以資源為單位判斷衝突（Asset 的兩個檔案）；22 §4.1 `Specdesk-Author` 列出所有寫入過的人。SQLite 和 PostgreSQL 跑同一份。

const CLI: ProjectActor = { kind: 'cli', label: 'test' }
type Account = Extract<ProjectActor, { kind: 'account' }>
const GIT_HEAVY_MS = 60_000

const PNG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4])
const PNG2 = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 9, 9, 9, 9])
const b64 = (bytes: Buffer) => bytes.toString('base64')
/** 遠端一開始就有的 Asset（衝突的測試用）。 */
const SEEDED_ID = '01936b3e-7d2a-7c4e-8f00-0000000000c1'

async function seedAsset(workspaceRoot: string, name = 'seed.png'): Promise<void> {
	const directory = join(workspaceRoot, 'assets', SEEDED_ID)
	await mkdir(directory, { recursive: true })
	await writeFile(join(directory, 'content'), PNG)
	await writeFile(join(directory, 'asset.json'), resourceJsonBytes({ id: SEEDED_ID, name, mediaType: 'image/png', size: PNG.length, digest: assetDigest(PNG) }))
}

async function setModules(engine: FileNativePersistence, modules: readonly string[]): Promise<void> {
	const current = (await engine.workspace.read('workspace'))!
	const result = await engine.workspace.compareAndSwap({ key: 'workspace', expectedRevision: current.revision, resource: { ...current.resource, modules } as unknown as WorkspaceManifest })
	if (!result.ok) throw new Error('revision conflict')
}

function pushToRemote(remote: BareRepository, mutate: (workTree: string) => Promise<void> | void): Promise<string> {
	return (async () => {
		git(remote.workTree, 'checkout', '-q', 'main')
		git(remote.workTree, 'pull', '-q', '--ff-only', 'origin', 'main')
		await mutate(remote.workTree)
		git(remote.workTree, 'add', '-A')
		git(remote.workTree, 'commit', '-q', '-m', 'upstream change')
		git(remote.workTree, 'push', '-q', 'origin', 'main')
		return git(remote.workTree, 'rev-parse', 'HEAD').trim()
	})()
}

describe.each(TEST_DATABASE_KINDS)('Assets in change sets on %s (P1-07)', (kind) => {
	let target: TestDatabaseTarget
	let database: PlatformDatabase
	let accounts: AccountService
	let projects: ProjectService
	let repositories: ProjectRepositoryStore
	let store: ChangeSetStore
	let approvalStore: ApprovalStore
	let lastValidStore: LastValidSettingsStore
	let tokens: TokenService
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
		store = new ChangeSetStore({ db: database.db })
		approvalStore = new ApprovalStore({ db: database.db })
		lastValidStore = new LastValidSettingsStore({ db: database.db })
		tokens = new TokenService({ db: database.db, projects, policy: () => ({ tokenMaxLifetimeDays: 365, personalTokenElevatedPermissions: 'allow' }) })
		base = await makeDirectoryOutsideGit('specdesk-assets-')
	})

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
	})

	afterAll(async () => {
		await target.dispose()
		await rm(base, { recursive: true, force: true })
	})

	async function account(): Promise<Account> {
		const name = `u-${randomBytes(4).toString('hex')}`
		const created = await accounts.createAccount({ username: name, displayName: `Person ${name}` }, { kind: 'system' })
		return { kind: 'account', accountId: created.account.id }
	}

	async function refusal(promise: Promise<unknown>): Promise<AssetError | ChangeSetError | ProjectError | MergeError> {
		try {
			await promise
		}
		catch (error) {
			if (error instanceof AssetError || error instanceof ChangeSetError || error instanceof ProjectError || error instanceof MergeError) return error
			throw error
		}
		throw new Error('expected a refusal')
	}

	/** 走完 G0 的專案，加上和伺服器 runtime 一樣接起來的變更集、Workspace 設定、核准（讀目標分支上的規則）、merge 和 Asset。 */
	async function harness(options: Readonly<{ maxBytes?: number; referenceSources?: readonly AssetReferenceSource[]; seed?: boolean; gitattributes?: string }> = {}) {
		const home = join(base, `home-${randomBytes(4).toString('hex')}`)
		await mkdir(home, { recursive: true })
		const admin = await account()
		const remote = await createBareRepository({
			prepare: async (workTree) => {
				await writeCurrentWorkspace(join(workTree, '.specdesk'))
				if (options.seed) await seedAsset(join(workTree, '.specdesk'))
				// 規格 repo 的 `.gitattributes`（人維護的檔案，D70）。
				if (options.gitattributes !== undefined) await writeFile(join(workTree, '.gitattributes'), options.gitattributes)
			},
		})
		cleanups.push(remote.dispose)
		const g0 = await createG0Project({ projects, repositories }, { dataDirectory: home, adminAccountId: admin.accountId, remote })
		const writeGate = createProjectWriteGate()
		const gitLock = createProjectGitLock()
		const holder: { service?: ChangeSetService; merges?: MergeService; settings?: WorkspaceSettingsService } = {}
		const registry = createProjectRuntimeRegistry({
			dataDirectory: home,
			lookup: createDatabaseProjectLookup({ projects: async () => projects, repositories: async () => repositories, dataDirectory: home }),
			extensions: [{ name: 'change-sets', open: context => holder.service!.extension.open(context) }],
		})
		const fetcher = createProjectFetcher({
			projects: async () => projects,
			repositories: async () => repositories,
			dataDirectory: home,
			allowLocalRemotes: true,
			gitLock,
			onFetched: async (id) => {
				await holder.merges!.afterFetch(id)
				await holder.settings!.afterFetch(id)
				await holder.service!.afterFetch(id)
			},
			onRecloned: async (id) => {
				await registry.unload(id)
				await holder.service!.afterReclone(id)
			},
		})
		const settings = createWorkspaceSettingsService({ projects: async () => projects, repositories: async () => repositories, changeSets: () => holder.service!, lastValidSettings: async () => lastValidStore, dataDirectory: home, gitLock })
		holder.settings = settings
		const service = createChangeSetService({
			projects: async () => projects,
			repositories: async () => repositories,
			changeSets: async () => store,
			tokens: async () => tokens,
			registry: () => registry,
			dataDirectory: home,
			writeGate,
			gitLock,
			allowLocalRemotes: true,
			backupDelayMs: 20,
			backupRetryMs: 50,
			backupSigner: () => keyring.changeSetBackups,
			fetchNow: id => fetcher.fetchNow(id),
			defaultTargetBranch: id => settings.defaultTargetBranch(id),
		})
		holder.service = service
		const approvals = createApprovalService({
			projects: async () => projects,
			changeSets: async () => store,
			approvals: async () => approvalStore,
			tokens: async () => tokens,
			changeSetService: () => service,
			writeGate,
			rules: workspaceApprovalRules(settings),
		})
		const merges = createMergeService({
			projects: async () => projects,
			repositories: async () => repositories,
			changeSets: async () => store,
			tokens: async () => tokens,
			changeSetService: () => service,
			approvals: () => approvals,
			workspaceSettings: () => settings,
			registry: () => registry,
			dataDirectory: home,
			writeGate,
			gitLock,
			allowLocalRemotes: true,
			mergeSigner: () => keyring.changeSetMerges,
			fetchNow: id => fetcher.fetchNow(id),
		})
		holder.merges = merges
		const assets = createAssetService({ changeSets: () => service, maxBytes: () => options.maxBytes ?? 2 * 1024 * 1024, ...(options.referenceSources ? { referenceSources: options.referenceSources } : {}) })
		cleanups.push(async () => {
			await fetcher.close()
			await service.close()
			await registry.close()
		})
		const roles = await projects.listRoles(g0.projectId, CLI)
		const settingsRole = roles.find(role => role.template === 'project-settings')!.id
		return { ...g0, home, admin, service, approvals, merges, assets, settings, registry, settingsRole }
	}

	type Harness = Awaited<ReturnType<typeof harness>>

	/** 專案的新成員，帶一個只有這些權限的職責。 */
	async function memberWith(h: Harness, permissions: readonly string[]): Promise<Account> {
		const role = await projects.createRole(h.projectId, { name: `r-${randomBytes(3).toString('hex')}`, permissions }, CLI)
		const actor = await account()
		await projects.addMember(h.projectId, { accountId: actor.accountId, roleIds: [role.id] }, CLI)
		return actor
	}

	async function agentToken(h: Harness, owner: Account, permissions: readonly string[]): Promise<ProjectActor> {
		const created = await tokens.create(h.projectId, { name: 'Agent', type: 'agent', expiresAt: Date.now() + 30 * DAY_MS, permissions }, owner)
		return { kind: 'account', accountId: owner.accountId, via: { tokenId: created.token.id, projectId: h.projectId, permissions } }
	}

	function mcpContext(h: Harness, actor: ProjectActor): McpCallContext {
		return { projectId: h.projectId, slug: h.slug, actor } as unknown as McpCallContext
	}

	it('lets a token with only topic.write upload an Asset through MCP; no write permission, or not being a member, is refused (D154)', async () => {
		const h = await harness()
		const writer = await memberWith(h, ['topic.write'])
		const agent = await agentToken(h, writer, ['topic.write'])
		const opened = await h.service.open(h.projectId, { title: '上傳 logo' }, agent)
		const services = { assets: () => h.assets } as unknown as McpServices
		const upload = MCP_TOOLS.find(tool => tool.name === 'upload_asset')!
		const result = await upload.run({ changeSetId: opened.id, name: 'logo.png', mediaType: 'image/png', contentBase64: b64(PNG) } as never, mcpContext(h, agent), services) as Awaited<ReturnType<AssetService['upload']>>
		expect(result).toMatchObject({ written: true, changeSet: { id: opened.id, writeSequence: 1 }, asset: { name: 'logo.png', mediaType: 'image/png', size: PNG.length, digest: assetDigest(PNG), deleted: false } })
		// 檔案在變更集的 head 裡（20 §8：放在 Git 的 assets/<id>/ 底下）。
		const head = (await store.get(h.projectId, opened.id))!.headCommit
		expect(git(h.clone, 'ls-tree', '-r', '--name-only', head, `.specdesk/assets/${result.asset.id}`).trim().split('\n')).toEqual([`.specdesk/assets/${result.asset.id}/asset.json`, `.specdesk/assets/${result.asset.id}/content`])
		expect(Number(git(h.clone, 'cat-file', '-s', `${head}:.specdesk/assets/${result.asset.id}/content`).trim())).toBe(PNG.length)
		// 作者記成 Asset（不是任何分類的作者），token 寫的算擁有者寫的（D85、D178）。
		expect((await store.authors(opened.id)).map(author => ({ accountId: author.accountId, category: author.category }))).toEqual([{ accountId: writer.accountId, category: 'asset' }])
		// 讀取：列表、單一、內容。
		expect(await h.assets.list(h.projectId, opened.id, agent)).toEqual([result.asset])
		expect((await h.assets.content(h.projectId, opened.id, result.asset.id, agent)).content).toEqual(PNG)
		// 只有讀取權限（沒有任何撰寫權限）的 token：拒絕，什麼都沒寫。
		const reader = await agentToken(h, writer, [])
		expect(await refusal(h.assets.upload(h.projectId, opened.id, { name: 'x.png', mediaType: 'image/png', contentBase64: b64(PNG) }, reader))).toMatchObject({ code: 'auth.scope_denied' })
		// 不是成員：找不到專案，先於輸入檢查（輸入是壞的也一樣）。
		const stranger = await account()
		expect(await refusal(h.assets.upload(h.projectId, opened.id, { name: '', mediaType: 'nope', contentBase64: '!' }, stranger))).toMatchObject({ code: 'project.not_found' })
		expect((await store.get(h.projectId, opened.id))!.writeSequence).toBe(1)
	}, GIT_HEAVY_MS)

	it('replaces the content under the same ID, refuses a stale revision, and soft-deletes and restores (20 §8, D58)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '換 logo' }, h.admin)
		const { asset } = await h.assets.upload(h.projectId, opened.id, { name: 'logo.png', mediaType: 'image/png', contentBase64: b64(PNG) }, h.admin)
		const replaced = await h.assets.replace(h.projectId, opened.id, asset.id, { expectedRevision: asset.revision, mediaType: 'image/png', contentBase64: b64(PNG2) }, h.admin)
		expect(replaced).toMatchObject({ written: true, asset: { id: asset.id, name: 'logo.png', size: PNG2.length, digest: assetDigest(PNG2) } })
		expect(replaced.asset.revision).not.toBe(asset.revision)
		expect((await h.assets.content(h.projectId, opened.id, asset.id, h.admin)).content).toEqual(PNG2)
		expect(await refusal(h.assets.replace(h.projectId, opened.id, asset.id, { expectedRevision: asset.revision, mediaType: 'image/png', contentBase64: b64(PNG) }, h.admin))).toMatchObject({ code: 'asset.revision_conflict' })
		const removed = await h.assets.remove(h.projectId, opened.id, asset.id, { expectedRevision: replaced.asset.revision }, h.admin)
		expect(removed.asset).toMatchObject({ id: asset.id, deleted: true, digest: assetDigest(PNG2) })
		expect(await h.assets.list(h.projectId, opened.id, h.admin)).toEqual([])
		expect(await h.assets.list(h.projectId, opened.id, h.admin, { includeDeleted: true })).toMatchObject([{ id: asset.id, deleted: true }])
		expect(await refusal(h.assets.replace(h.projectId, opened.id, asset.id, { expectedRevision: removed.asset.revision, mediaType: 'image/png', contentBase64: b64(PNG) }, h.admin))).toMatchObject({ code: 'asset.deleted' })
		const restored = await h.assets.restore(h.projectId, opened.id, asset.id, { expectedRevision: removed.asset.revision }, h.admin)
		expect(restored.asset).toMatchObject({ deleted: false, revision: replaced.asset.revision })
		expect(await refusal(h.assets.get(h.projectId, opened.id, '01936b3e-7d2a-7c4e-8f00-0000000000ff', h.admin))).toMatchObject({ code: 'asset.not_found' })
	}, GIT_HEAVY_MS)

	it('refuses content over the platform size limit before writing, and content whose bytes contradict its declared type (D249)', async () => {
		const h = await harness({ maxBytes: 1024 })
		const opened = await h.service.open(h.projectId, { title: '太大' }, h.admin)
		const big = Buffer.concat([PNG, Buffer.alloc(1025 - PNG.length)])
		expect(await refusal(h.assets.upload(h.projectId, opened.id, { name: 'big.png', mediaType: 'image/png', contentBase64: b64(big) }, h.admin))).toMatchObject({ code: 'asset.too_large' })
		// 大小照 base64 的長度先判斷，不解碼：太長的字串即使不是合法的 base64，也是因為太大被拒。
		expect(await refusal(h.assets.upload(h.projectId, opened.id, { name: 'big.png', mediaType: 'image/png', contentBase64: '!'.repeat(4 * 400) }, h.admin))).toMatchObject({ code: 'asset.too_large' })
		// 剛好在上限內的可以。
		const fits = Buffer.concat([PNG, Buffer.alloc(1024 - PNG.length)])
		expect((await h.assets.upload(h.projectId, opened.id, { name: 'fits.png', mediaType: 'image/png', contentBase64: b64(fits) }, h.admin)).asset.size).toBe(1024)
		const { asset } = (await h.assets.list(h.projectId, opened.id, h.admin)).map(item => ({ asset: item }))[0]!
		expect(await refusal(h.assets.replace(h.projectId, opened.id, asset.id, { expectedRevision: asset.revision, mediaType: 'image/png', contentBase64: b64(big) }, h.admin))).toMatchObject({ code: 'asset.too_large' })
		// 宣告成 PDF 的 PNG、宣告成 PNG 的 SVG：拒絕。空的內容、壞的 base64 也拒絕。
		expect(await refusal(h.assets.upload(h.projectId, opened.id, { name: 'x.pdf', mediaType: 'application/pdf', contentBase64: b64(PNG) }, h.admin))).toMatchObject({ code: 'asset.media_type_mismatch' })
		expect(await refusal(h.assets.upload(h.projectId, opened.id, { name: 'x.png', mediaType: 'image/png', contentBase64: b64(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')) }, h.admin))).toMatchObject({ code: 'asset.media_type_mismatch' })
		expect(await refusal(h.assets.upload(h.projectId, opened.id, { name: 'x.png', mediaType: 'image/png', contentBase64: '' }, h.admin))).toMatchObject({ code: 'asset.empty' })
		expect(await refusal(h.assets.upload(h.projectId, opened.id, { name: 'x.png', mediaType: 'image/png', contentBase64: 'AA AA' }, h.admin))).toMatchObject({ code: 'asset.invalid_base64' })
		// 被拒的寫入什麼都沒留下：只有剛好在上限內的那一次。
		expect((await store.get(h.projectId, opened.id))!.writeSequence).toBe(1)
		expect(await h.assets.list(h.projectId, opened.id, h.admin)).toHaveLength(1)
	}, GIT_HEAVY_MS)

	it('lists the Assets no resource refers to; the reference sources plug in (D115)', async () => {
		const referenced = new Set<string>()
		const source: AssetReferenceSource = { name: 'test.references', referencedAssetIds: async () => referenced }
		const h = await harness({ referenceSources: [source] })
		const opened = await h.service.open(h.projectId, { title: '引用' }, h.admin)
		const a = (await h.assets.upload(h.projectId, opened.id, { name: 'a.png', mediaType: 'image/png', contentBase64: b64(PNG) }, h.admin)).asset
		const b = (await h.assets.upload(h.projectId, opened.id, { name: 'b.png', mediaType: 'image/png', contentBase64: b64(PNG2) }, h.admin)).asset
		expect((await h.assets.list(h.projectId, opened.id, h.admin, { unreferenced: true })).map(item => item.id)).toEqual([a.id, b.id])
		referenced.add(a.id)
		expect((await h.assets.list(h.projectId, opened.id, h.admin, { unreferenced: true })).map(item => item.id)).toEqual([b.id])
		expect((await h.assets.list(h.projectId, opened.id, h.admin)).map(item => item.id)).toEqual([a.id, b.id])
		// 已軟刪除的不在清單裡（已經處理過了）。
		await h.assets.remove(h.projectId, opened.id, b.id, { expectedRevision: b.revision }, h.admin)
		expect(await h.assets.list(h.projectId, opened.id, h.admin, { unreferenced: true })).toEqual([])
		// 產品目前沒有任何能引用 Asset 的資源：預設的來源是空的，每個 Asset 都算沒有引用。
		const plain = createAssetService({ changeSets: () => h.service, maxBytes: () => 1024 })
		expect((await plain.list(h.projectId, opened.id, h.admin, { unreferenced: true })).map(item => item.id)).toEqual([a.id])
	}, GIT_HEAVY_MS)

	it('merges a change set that only changes Assets with zero approvals, but only for someone with changeset.merge (D249)', async () => {
		const h = await harness()
		const writer = await memberWith(h, ['topic.write'])
		const opened = await h.service.open(h.projectId, { title: '只有 Asset' }, writer)
		const { asset } = await h.assets.upload(h.projectId, opened.id, { name: 'logo.png', mediaType: 'image/png', contentBase64: b64(PNG) }, writer)
		await h.service.markReady(h.projectId, opened.id, writer)
		const evaluation = await h.approvals.evaluateForMerge(h.projectId, opened.id)
		expect(evaluation).toMatchObject({ satisfied: true, changedCategories: [], unclassifiedPaths: [], approvals: [], diagnostics: [] })
		// 寫的人沒有 merge 變更集的權限：拒絕。
		expect(await refusal(h.merges.merge(h.projectId, opened.id, writer))).toMatchObject({ code: 'auth.scope_denied' })
		// 有 changeset.merge 的人（專案設定職責）不必核准就能 merge。
		const result = await h.merges.merge(h.projectId, opened.id, h.admin)
		expect(result).toMatchObject({ changeSet: { state: 'merged' } })
		const merged = git(h.remote.path, 'rev-parse', 'refs/heads/main').trim()
		expect(git(h.remote.path, 'ls-tree', '-r', '--name-only', merged, '.specdesk/assets').trim().split('\n')).toEqual([`.specdesk/assets/${asset.id}/asset.json`, `.specdesk/assets/${asset.id}/content`])
		// trailer 列出寫入的人（22 §4.1：所有寫入過的人），沒有核准人。
		const body = git(h.remote.path, 'show', '-s', '--format=%B', merged)
		const name = (await accounts.getAccount(writer.accountId)).displayName
		expect(body).toContain(`Specdesk-Author: ${name} <account:${writer.accountId}>`)
		expect(body).not.toContain('Specdesk-Approved-By')
	}, GIT_HEAVY_MS)

	it('still needs the usual approvals for the other resources in the change set (D249)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'Asset 加上設定' }, h.admin)
		await h.assets.upload(h.projectId, opened.id, { name: 'logo.png', mediaType: 'image/png', contentBase64: b64(PNG) }, h.admin)
		const written = await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['ui']) })
		await h.service.markReady(h.projectId, opened.id, h.admin)
		const before = await h.approvals.evaluateForMerge(h.projectId, opened.id)
		expect(before).toMatchObject({ satisfied: false, changedCategories: ['config'], unclassifiedPaths: [] })
		expect(before.diagnostics.map(item => item.code)).toEqual(['approval.category_unsatisfied'])
		expect(await refusal(h.merges.merge(h.projectId, opened.id, h.admin))).toMatchObject({ code: 'merge.restrictions' })
		await h.approvals.approve(h.projectId, opened.id, { writeSequence: written.changeSet.writeSequence, targetGeneration: written.changeSet.targetGeneration, roleIds: [h.settingsRole] }, h.admin)
		expect((await h.approvals.evaluateForMerge(h.projectId, opened.id)).satisfied).toBe(true)
	}, GIT_HEAVY_MS)

	it('keeps failing closed for any other file under assets/: only the two Asset files are exempt (22 §2.1, D249)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '夾帶' }, h.admin)
		let id = ''
		await h.service.write(h.projectId, opened.id, h.admin, {
			categories: ['asset'],
			run: async (engine) => {
				id = (await engine.assets.create({ name: 'logo.png', mediaType: 'image/png', content: PNG })).id
				// 不屬於 Asset 配置的檔案（例如在 specdesk 之外放進來的）跟著同一次 commit 進去。
				await writeFile(join(engine.root, 'assets', id, 'evil.html'), '<script>alert(1)</script>')
				await mkdir(join(engine.root, 'assets', 'not-an-id'), { recursive: true })
				await writeFile(join(engine.root, 'assets', 'not-an-id', 'content'), 'x')
			},
		})
		await h.service.markReady(h.projectId, opened.id, h.admin)
		const evaluation = await h.approvals.evaluateForMerge(h.projectId, opened.id)
		expect(evaluation).toMatchObject({ satisfied: false, changedCategories: [] })
		expect([...evaluation.unclassifiedPaths].sort()).toEqual([`assets/${id}/evil.html`, 'assets/not-an-id/content'])
		expect(evaluation.diagnostics.map(item => item.code)).toEqual(['approval.unknown_resource', 'approval.unknown_resource'])
	}, GIT_HEAVY_MS)

	it('treats both files of an Asset as one resource when syncing: a conflict on one keeps the target version of both (D176)', async () => {
		const h = await harness({ seed: true })
		const opened = await h.service.open(h.projectId, { title: '替換種子' }, h.admin)
		const seeded = await h.assets.get(h.projectId, opened.id, SEEDED_ID, h.admin)
		await h.assets.replace(h.projectId, opened.id, SEEDED_ID, { expectedRevision: seeded.revision, mediaType: 'image/png', contentBase64: b64(PNG2) }, h.admin)
		// 目標分支同時只改了名稱（只有 asset.json）。
		await pushToRemote(h.remote, workTree => seedAsset(join(workTree, '.specdesk'), 'renamed.png'))
		const synced = await h.service.sync(h.projectId, opened.id, h.admin)
		// 兩個檔案都是衝突，內容沒有一半是我方、一半是目標分支：讀得出內容，是目標分支的版本。
		expect(synced.conflicts.map(conflict => conflict.path).sort()).toEqual([`assets/${SEEDED_ID}/asset.json`, `assets/${SEEDED_ID}/content`])
		const target = await h.assets.content(h.projectId, opened.id, SEEDED_ID, h.admin)
		expect(target).toMatchObject({ asset: { name: 'renamed.png', digest: assetDigest(PNG) }, content: PNG })
		// 二進位的內容不當成文字回傳。
		const versions = await h.service.conflicts(h.projectId, opened.id, h.admin)
		expect(versions.find(item => item.path.endsWith('/content'))).toMatchObject({ ours: { exists: true, content: null }, theirs: { exists: true, content: null } })
		// 帶目標分支版本的 revision 重新替換（D230），一次解掉兩個衝突。
		const rewritten = await h.assets.replace(h.projectId, opened.id, SEEDED_ID, { expectedRevision: target.asset.revision, mediaType: 'image/png', contentBase64: b64(PNG2) }, h.admin)
		expect(rewritten.changeSet.conflicts).toEqual([])
		expect(rewritten.asset).toMatchObject({ name: 'renamed.png', digest: assetDigest(PNG2) })
	}, GIT_HEAVY_MS)

	it('serves the content as an attachment unless it is a raster image, never sniffed or scripted', async () => {
		const asset = { id: SEEDED_ID, name: 'a "b".svg', mediaType: 'image/svg+xml', size: 4, digest: assetDigest(Buffer.from('<svg')), revision: 'r', deleted: false }
		const fake = { content: async () => ({ asset, content: Buffer.from('<svg') }) } as unknown as AssetService
		const app = createApp()
		app.use(eventHandler((event) => { event.context.specdeskPrincipal = { type: 'account', account: { id: 'a', username: 'a', displayName: 'A', admin: false }, credential: 'session', credentialId: 's' } }))
		const router = createRouter()
		router.get('/p/:slug/:changeSetId/:assetId', eventHandler(event => getAssetContentForHttp(event, { assets: () => fake })))
		app.use(router)
		const handle = toWebHandler(app)
		const svg = await handle(new Request(`http://localhost/p/s/c/${SEEDED_ID}`))
		expect(svg.headers.get('content-type')).toBe('application/octet-stream')
		expect(svg.headers.get('content-disposition')).toBe('attachment; filename*=UTF-8\'\'a%20%22b%22.svg')
		expect(svg.headers.get('x-content-type-options')).toBe('nosniff')
		expect(svg.headers.get('content-security-policy')).toBe('default-src \'none\'; sandbox')
		expect(Buffer.from(await svg.arrayBuffer()).toString()).toBe('<svg')
		const png = { ...asset, name: 'logo.png', mediaType: 'image/png' }
		const pngFake = { content: async () => ({ asset: png, content: PNG }) } as unknown as AssetService
		const pngRouter = createRouter()
		pngRouter.get('/q/:slug/:changeSetId/:assetId', eventHandler(event => getAssetContentForHttp(event, { assets: () => pngFake })))
		app.use(pngRouter)
		const image = await handle(new Request(`http://localhost/q/s/c/${SEEDED_ID}`))
		expect(image.headers.get('content-type')).toBe('image/png')
		expect(image.headers.get('content-disposition')).toBe('inline; filename*=UTF-8\'\'logo.png')
		expect(Buffer.from(await image.arrayBuffer())).toEqual(PNG)
	})

	it('resolves both conflicted files of an Asset when the target version is accepted, with any write permission, recording the author as asset (D176, D154, D178)', async () => {
		const h = await harness({ seed: true })
		const opened = await h.service.open(h.projectId, { title: '採用目標' }, h.admin)
		const seeded = await h.assets.get(h.projectId, opened.id, SEEDED_ID, h.admin)
		const ours = await h.assets.replace(h.projectId, opened.id, SEEDED_ID, { expectedRevision: seeded.revision, mediaType: 'image/png', contentBase64: b64(PNG2) }, h.admin)
		await pushToRemote(h.remote, workTree => seedAsset(join(workTree, '.specdesk'), 'renamed.png'))
		const synced = await h.service.sync(h.projectId, opened.id, h.admin)
		expect(synced.conflicts).toHaveLength(2)
		// 衝突中時帶我方的舊 revision：說明要帶目標分支版本的 revision（D230）。
		const stale = await refusal(h.assets.replace(h.projectId, opened.id, SEEDED_ID, { expectedRevision: ours.asset.revision, mediaType: 'image/png', contentBase64: b64(PNG2) }, h.admin))
		expect(stale).toMatchObject({ code: 'asset.revision_conflict' })
		expect(stale.message).toContain('conflicts with the target branch')
		// 沒有任何撰寫權限的成員不能採用。
		const reader = await memberWith(h, ['topic.approve'])
		expect(await refusal(h.service.acceptTarget(h.projectId, opened.id, { path: `assets/${SEEDED_ID}/content` }, reader))).toMatchObject({ code: 'auth.scope_denied' })
		// 只有 topic.write 的成員採用內容那一列：兩列一起解決。
		const writer = await memberWith(h, ['topic.write'])
		const accepted = await h.service.acceptTarget(h.projectId, opened.id, { path: `assets/${SEEDED_ID}/content` }, writer)
		expect(accepted.conflicts).toEqual([])
		expect(await h.assets.content(h.projectId, opened.id, SEEDED_ID, h.admin)).toMatchObject({ asset: { name: 'renamed.png', digest: assetDigest(PNG) }, content: PNG })
		expect((await store.authors(opened.id)).filter(author => author.accountId === writer.accountId).map(author => author.category)).toEqual(['asset'])
	}, GIT_HEAVY_MS)

	it('renames an Asset without touching its content or digest (D57)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '改名' }, h.admin)
		const { asset } = await h.assets.upload(h.projectId, opened.id, { name: 'logo.png', mediaType: 'image/png', contentBase64: b64(PNG) }, h.admin)
		const head = (await store.get(h.projectId, opened.id))!.headCommit
		const renamed = await h.assets.rename(h.projectId, opened.id, asset.id, { expectedRevision: asset.revision, name: '品牌標誌.png' }, h.admin)
		expect(renamed.asset).toMatchObject({ id: asset.id, name: '品牌標誌.png', digest: asset.digest, size: asset.size })
		expect(renamed.asset.revision).not.toBe(asset.revision)
		// 這次 commit 只改到 asset.json。
		const after = (await store.get(h.projectId, opened.id))!.headCommit
		expect(git(h.clone, 'diff', '--name-only', head, after).trim().split('\n')).toEqual([`.specdesk/assets/${asset.id}/asset.json`])
		expect((await h.assets.content(h.projectId, opened.id, asset.id, h.admin)).content).toEqual(PNG)
		expect(await refusal(h.assets.rename(h.projectId, opened.id, asset.id, { expectedRevision: asset.revision, name: 'x.png' }, h.admin))).toMatchObject({ code: 'asset.revision_conflict' })
		expect(await refusal(h.assets.rename(h.projectId, opened.id, asset.id, { expectedRevision: renamed.asset.revision, name: 'a\u202Egnp.exe' }, h.admin))).toMatchObject({ code: 'asset.invalid_name' })
	}, GIT_HEAVY_MS)


	it('upgrades a clone made before verbatim Workspace bytes: converted checkouts come back clean, uncommitted edits stay, merges and later commits have no spurious changes (20 §8)', async () => {
		const h = await harness({ gitattributes: '* text=auto eol=crlf\n' })
		const lf = Buffer.from('a,b\nc,d\n')
		const opened = await h.service.open(h.projectId, { title: '升級前' }, h.admin)
		const table = (await h.assets.upload(h.projectId, opened.id, { name: 'table.csv', mediaType: 'text/csv', contentBase64: b64(lf) }, h.admin)).asset
		await h.assets.upload(h.projectId, opened.id, { name: 'logo.png', mediaType: 'image/png', contentBase64: b64(PNG) }, h.admin)
		// 模擬這個版本之前的 clone：沒有 info/attributes，Workspace 照 repo 的 `.gitattributes` 轉換後取出（JSON 和 CSV 變成 CRLF）。
		await h.registry.unload(h.projectId)
		const worktree = join(projectDataLayout(h.home, h.projectId).worktrees, opened.id)
		await rm(join(h.clone, '.git', 'info', 'attributes'))
		for (const directory of [h.clone, worktree]) {
			await rm(join(directory, '.specdesk'), { recursive: true, force: true })
			git(directory, 'checkout', '--', '.specdesk')
			expect(git(directory, 'status', '--porcelain', '--', '.specdesk'), directory).toBe('')
		}
		expect(await readFile(join(worktree, '.specdesk', 'assets', table.id, 'content'))).toEqual(Buffer.from('a,b\r\nc,d\r\n'))
		expect((await readFile(join(h.clone, '.specdesk', 'workspace.json'))).includes(0x0D)).toBe(true)
		// 崩潰留下、還沒 commit 的寫入（和 index 不一致）：升級不能蓋掉它。
		const edited = join(worktree, '.specdesk', 'assets', table.id, 'asset.json')
		const uncommitted = Buffer.concat([await readFile(edited), Buffer.from(' ')])
		await writeFile(edited, uncommitted)
		// 開專案的 context 時升級（還沒有任何變更集的引擎）。
		await h.registry.open(h.projectId)
		expect(await readFile(join(h.clone, '.git', 'info', 'attributes'), 'utf8')).toContain('/.specdesk/** -text')
		expect(git(h.clone, 'status', '--porcelain')).toBe('')
		expect((await readFile(join(h.clone, '.specdesk', 'workspace.json'))).includes(0x0D)).toBe(false)
		expect(git(worktree, 'status', '--porcelain')).toBe(` M .specdesk/assets/${table.id}/asset.json\n`)
		expect(await readFile(edited)).toEqual(uncommitted)
		expect(await readFile(join(worktree, '.specdesk', 'assets', table.id, 'content'))).toEqual(lf)
		// 拿掉那筆模擬的寫入之後照常使用：內容讀得到、merge 成功、主要 worktree 跟上遠端。
		git(worktree, 'checkout', '--', `.specdesk/assets/${table.id}/asset.json`)
		expect((await h.assets.content(h.projectId, opened.id, table.id, h.admin)).content).toEqual(lf)
		await h.service.markReady(h.projectId, opened.id, h.admin)
		const merged = await h.merges.merge(h.projectId, opened.id, h.admin)
		expect(git(h.clone, 'rev-parse', 'HEAD').trim()).toBe(merged.commit)
		expect(git(h.clone, 'status', '--porcelain')).toBe('')
		// 之後的寫入只改到寫的東西。
		const next = await h.service.open(h.projectId, { title: '升級後' }, h.admin)
		const before = (await store.get(h.projectId, next.id))!.headCommit
		const current = await h.assets.get(h.projectId, next.id, table.id, h.admin)
		const renamed = await h.assets.rename(h.projectId, next.id, table.id, { expectedRevision: current.revision, name: 'renamed.csv' }, h.admin)
		expect(git(h.clone, 'diff', '--name-only', before, renamed.changeSet.headCommit).trim()).toBe(`.specdesk/assets/${table.id}/asset.json`)
	}, GIT_HEAVY_MS)

	// 20 §8〔推得：D249、D59〕：Asset 的位元組原樣進 Git，不受規格 repo 的 `.gitattributes` 影響（換行、filter、ident）。
	for (const [label, attributes] of [['text=auto with a filter and ident', '* text=auto\n*.json filter=evil ident\n*.csv ident\n'], ['text with eol=crlf', '* text eol=crlf\n']] as const) {
		it(`keeps Asset and JSON bytes verbatim through upload, merge and a fresh change set despite .gitattributes (${label})`, async () => {
			const h = await harness({ gitattributes: attributes })
			const csv = Buffer.from('a,b\r\nc,d\n$Id$\r\n')
			const opened = await h.service.open(h.projectId, { title: '原樣' }, h.admin)
			const table = (await h.assets.upload(h.projectId, opened.id, { name: 'table.csv', mediaType: 'text/csv', contentBase64: b64(csv) }, h.admin)).asset
			const image = (await h.assets.upload(h.projectId, opened.id, { name: 'logo.png', mediaType: 'image/png', contentBase64: b64(PNG) }, h.admin)).asset
			await h.service.markReady(h.projectId, opened.id, h.admin)
			await h.merges.merge(h.projectId, opened.id, h.admin)
			const merged = git(h.remote.path, 'rev-parse', 'refs/heads/main').trim()
			// Git 裡的物件就是上傳的位元組（`cat-file blob` 不經過任何轉換）。
			const blob = (path: string) => execFileSync('git', ['cat-file', 'blob', `${merged}:.specdesk/${path}`], { cwd: h.remote.path })
			expect(blob(`assets/${table.id}/content`)).toEqual(csv)
			expect(blob(`assets/${image.id}/content`)).toEqual(PNG)
			expect(blob('workspace.json').includes(0x0D)).toBe(false)
			// 新的變更集（新的 worktree）讀得到同樣的內容；主要 worktree 的 JSON 也沒有被轉換。
			const fresh = await h.service.open(h.projectId, { title: '讀回來' }, h.admin)
			expect((await h.assets.content(h.projectId, fresh.id, table.id, h.admin)).content).toEqual(csv)
			expect((await h.assets.content(h.projectId, fresh.id, image.id, h.admin)).content).toEqual(PNG)
			expect(execFileSync('cat', [join(h.clone, '.specdesk', 'workspace.json')]).includes(0x0D)).toBe(false)
			// 再寫一次（commit 經過 `git add`）也一樣。
			const replaced = await h.assets.replace(h.projectId, fresh.id, table.id, { expectedRevision: (await h.assets.get(h.projectId, fresh.id, table.id, h.admin)).revision, mediaType: 'text/csv', contentBase64: b64(Buffer.concat([csv, csv])) }, h.admin)
			expect(execFileSync('git', ['cat-file', 'blob', `${replaced.changeSet.headCommit}:.specdesk/assets/${table.id}/content`], { cwd: h.clone })).toEqual(Buffer.concat([csv, csv]))
		}, GIT_HEAVY_MS)
	}
})
