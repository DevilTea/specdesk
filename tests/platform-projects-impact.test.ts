import { randomBytes } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { assetDigest } from '../src/domain/assets'
import { generateUuidV7 } from '../src/domain/uuid-v7'
import { resourceJsonBytes } from '../src/persistence/file-native'
import { AccountService } from '../src/platform/accounts/service'
import { ASSET_WRITE_SCOPE } from '../src/platform/change-sets/categories'
import { ChangeSetStore } from '../src/platform/change-sets/store'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest } from '../src/platform/database/migrator'
import { ProjectService, type ProjectActor } from '../src/platform/projects/service'
import { ProjectRepositoryStore } from '../src/platform/repositories/store'
import { SecretKeyring } from '../src/platform/secret-key'
import { createChangeSetService } from '../src/server/projects/change-sets'
import { createDatabaseProjectLookup } from '../src/server/projects/database-lookup'
import { createProjectFetcher } from '../src/server/projects/fetcher'
import { createProjectGitLock } from '../src/server/projects/git-lock'
import { createProjectRuntimeRegistry } from '../src/server/projects/registry'
import { createSemanticService } from '../src/server/projects/semantic'
import { createProjectWriteGate } from '../src/server/projects/write-gate'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { createBareRepository, createG0Project, type BareRepository } from './support/g0'
import { git, makeDirectoryOutsideGit } from './support/git'
import { elementsOf, keyViewOf, lifecycleIds } from './support/lifecycle-elements'
import { noOtherRestrictions } from './support/merge-checks'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（P1-13，docs/plan/phase-1.md）：「改 Rule 時，`demonstrates` 它的 Scenario 受影響；只改 `notes` 時沒有受影響的資源；…；
// 改 Feature 裡的一條 Rule 時，只有引用那條 Rule 的一方受影響」，在變更集裡（D147：變更集撰寫期間隨時可以查）。其他照 RFC：
// - 24 §1：`get_changes(base?)` 預設比較變更集和目標分支；`get_impact(refs | base)`。
// - 23 §4、D230：衝突中的資源在 worktree 裡是目標分支的版本，所以這個變更集對它的修改在解決之前不在 diff 裡。
// - D154、D249：Asset 替換是 Asset 的修改。D122：所有成員都能讀，不是成員的人看不到專案。
// - F-01（D321）：每條 Rule 一個檔案，衝突和 revision 以 Rule 為單位；只改 `rank`、搬到另一個 Feature 列在 diff 裡、不讓引用方受影響
//   （D254，21 §5〔推得〕）。
// diff 和 Impact 的規則本身在 impact.test.ts；這裡測接線（從 Git 讀變更集的 base 和 head）。SQLite 和 PostgreSQL 跑同一份。

const CLI: ProjectActor = { kind: 'cli', label: 'test' }
type Account = Extract<ProjectActor, { kind: 'account' }>

describe.each(TEST_DATABASE_KINDS)('semantic diff and impact of change sets on %s', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, (kind) => {
	let target: TestDatabaseTarget
	let database: PlatformDatabase
	let accounts: AccountService
	let projects: ProjectService
	let repositories: ProjectRepositoryStore
	let store: ChangeSetStore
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
		base = await makeDirectoryOutsideGit('specdesk-impact-')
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

	/** 走完 G0 的專案（遠端的 main 已經有 Workspace 和 `prepare` 寫的內容），加上和伺服器 runtime 一樣接起來的變更集服務。 */
	async function harness(prepare: (workspace: string) => Promise<void>) {
		const home = join(base, `home-${randomBytes(4).toString('hex')}`)
		await mkdir(home, { recursive: true })
		const admin = await account()
		const remote = await createBareRepository({ prepare: async (workTree) => {
			await writeCurrentWorkspace(join(workTree, '.specdesk'))
			await prepare(join(workTree, '.specdesk'))
		} })
		cleanups.push(remote.dispose)
		const g0 = await createG0Project({ projects, repositories }, { dataDirectory: home, adminAccountId: admin.accountId, remote })
		const gitLock = createProjectGitLock()
		const holder: { service?: ReturnType<typeof createChangeSetService> } = {}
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
			onFetched: async (id) => { await holder.service!.afterFetch(id) },
			onRecloned: async (id) => {
				await registry.unload(id)
				await holder.service!.afterReclone(id)
			},
		})
		const service = createChangeSetService({
			projects: async () => projects,
			repositories: async () => repositories,
			changeSets: async () => store,
			registry: () => registry,
			dataDirectory: home,
			writeGate: createProjectWriteGate(),
			gitLock,
			allowLocalRemotes: true,
			backupDelayMs: 20,
			backupRetryMs: 50,
			backupSigner: () => keyring.changeSetBackups,
			fetchNow: id => fetcher.fetchNow(id),
		})
		holder.service = service
		cleanups.push(async () => {
			await fetcher.close()
			await service.close()
			await registry.close()
		})
		const member = async (template: string): Promise<Account> => {
			const actor = await account()
			const roleId = (await projects.listRoles(g0.projectId, CLI)).find(role => role.template === template)!.id
			await projects.addMember(g0.projectId, { accountId: actor.accountId, roleIds: [roleId] }, CLI)
			return actor
		}
		return { ...g0, remote, fetcher, service, semantic: createSemanticService({ changeSets: () => service, merges: noOtherRestrictions(store) }), member }
	}

	/** 有人直接在遠端的 main 上改了 Workspace（繞過服務）。 */
	async function pushToRemote(remote: BareRepository, mutate: (workspace: string) => Promise<void>): Promise<void> {
		git(remote.workTree, 'checkout', '-q', 'main')
		git(remote.workTree, 'fetch', '-q', 'origin')
		git(remote.workTree, 'reset', '-q', '--hard', 'origin/main')
		await mutate(join(remote.workTree, '.specdesk'))
		git(remote.workTree, 'add', '-A')
		git(remote.workTree, 'commit', '-q', '-m', 'outside change')
		git(remote.workTree, 'push', '-q', 'origin', 'main')
	}

	async function refusal(promise: Promise<unknown>): Promise<Error> {
		try { await promise }
		catch (error) {
			if (error instanceof Error) return error
			throw error
		}
		throw new Error('expected a refusal')
	}

	/**
	 * 目標分支上的規格：Feature（Rule r0、r1，各自的檔案）、另一個 Feature other，Scenario s0 demonstrates r0、s1 demonstrates r1、
	 * sf demonstrates Feature。
	 */
	function spec() {
		const ids = { featureId: generateUuidV7(), other: generateUuidV7(), r0: generateUuidV7(), r1: generateUuidV7(), s0: generateUuidV7(), s1: generateUuidV7(), sf: generateUuidV7() }
		const write = async (workspace: string, path: string, value: unknown) => {
			await mkdir(join(workspace, path, '..'), { recursive: true })
			await writeFile(join(workspace, path), resourceJsonBytes(value))
		}
		const ranks: Record<string, string> = { [ids.r0]: 'a2', [ids.r1]: 'a4' }
		const writeRule = (workspace: string, id: string, statement: string) => write(workspace, `semantic/rules/${id}.json`, { id, parent: ids.featureId, rank: ranks[id]!, statement: [{ text: statement }] })
		const scenarioFile = (id: string, demonstrates: string) => ({ id, title: `示範 ${demonstrates.slice(-4)}`, given: [], when: [{ text: [{ text: '開' }] }], then: [{ text: [{ text: '看到' }] }], demonstrates: [demonstrates] })
		return {
			ids,
			writeRule,
			prepare: async (workspace: string) => {
				await write(workspace, `semantic/features/${ids.featureId}.json`, { id: ids.featureId, title: '變更集', summary: '開、寫、merge', rank: 'a0' })
				await write(workspace, `semantic/features/${ids.other}.json`, { id: ids.other, title: '其他', summary: 'S', rank: 'a1' })
				await writeRule(workspace, ids.r0, '標題必填')
				await writeRule(workspace, ids.r1, '標題不超過 200 字')
				for (const [id, demonstrates] of [[ids.s0, ids.r0], [ids.s1, ids.r1], [ids.sf, ids.featureId]] as const) await write(workspace, `semantic/scenarios/${id}.json`, scenarioFile(id, demonstrates))
			},
		}
	}

	/** 用 ID 讀到的資源 revision。 */
	async function revisionOf(h: Awaited<ReturnType<typeof harness>>, changeSetId: string, id: string, actor: Account): Promise<string> {
		return (await h.semantic.node(h.projectId, changeSetId, id, actor)).resource.revision
	}

	it('lists the Scenario of a changed Rule while the change set is written, and nothing for notes; any member can read it (acceptance; D147, D247, D122)', async () => {
		const s = spec()
		const h = await harness(s.prepare)
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '改 Rule' }, pm)
		// 還沒寫入：沒有差別，也沒有受影響的節點。
		expect(await h.semantic.changes(h.projectId, opened.id, pm)).toMatchObject({ changeSet: { id: opened.id, writeSequence: 0, conflicts: [] }, base: opened.baseCommit, head: opened.headCommit, nodes: [] })
		const written = await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: s.ids.r0, data: { statement: '標題必填，不能只有空白' } }], expectedRevisions: { [s.ids.r0]: await revisionOf(h, opened.id, s.ids.r0, pm) } }, pm)
		const changes = await h.semantic.changes(h.projectId, opened.id, pm)
		expect(changes).toMatchObject({ changeSet: { writeSequence: 1, headCommit: written.changeSet.headCommit }, base: opened.baseCommit, head: written.changeSet.headCommit })
		expect(changes.nodes.map(node => [node.id, node.kind, node.status, node.parent, node.file])).toEqual([[s.ids.r0, 'rule', 'modified', s.ids.featureId, `semantic/rules/${s.ids.r0}.json`]])
		const impact = await h.semantic.impact(h.projectId, opened.id, pm)
		expect(impact.sources).toEqual([expect.objectContaining({ id: s.ids.r0, kind: 'rule', status: 'modified' })])
		expect(impact.affected).toEqual([expect.objectContaining({ id: s.ids.s0, kind: 'scenario', category: 'semantic', changed: false, via: [expect.objectContaining({ changed: s.ids.r0, relation: 'demonstrates' })] })])
		// 只改 r1 的 notes：r1 列在 diff 裡（只改了 notes），但不讓 s1 受影響。
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: s.ids.r1, data: { statement: '標題不超過 200 字', notes: '只是備註' } }], expectedRevisions: { [s.ids.r1]: await revisionOf(h, opened.id, s.ids.r1, pm) } }, pm)
		expect((await h.semantic.changes(h.projectId, opened.id, pm)).nodes.find(node => node.id === s.ids.r1)).toMatchObject({ status: 'unchanged', affectsReferrers: false, notesChanged: true })
		expect((await h.semantic.impact(h.projectId, opened.id, pm)).affected.map(item => [item.id, item.changed])).toEqual([[s.ids.s0, false]])
		// D149 照核准規則：受影響的 s0 只改了 notes，也算「這個變更集也改到它」（21 §5〔推得〕）。
		const scenario = await h.semantic.node(h.projectId, opened.id, s.ids.s0, pm)
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: s.ids.s0, data: { ...scenario.node.data, notes: '備註' } }], expectedRevisions: { [s.ids.s0]: scenario.resource.revision } }, pm)
		expect((await h.semantic.impact(h.projectId, opened.id, pm)).affected.map(item => [item.id, item.changed])).toEqual([[s.ids.s0, true]])
		// 改之前先查：`refs` 列出現在引用那些節點的一方（以節點為單位：r1 只有 s1，Feature 本身只有 sf）。
		const before = await h.semantic.impact(h.projectId, opened.id, pm, { refs: [s.ids.r1, s.ids.featureId, 'no-such-id'] })
		expect(before).toMatchObject({ base: null, unknownRefs: ['no-such-id'], sources: [{ id: s.ids.r1, status: 'given' }, { id: s.ids.featureId, status: 'given' }] })
		expect(before.affected.map(item => item.id).sort()).toEqual([s.ids.s1, s.ids.sf].sort())
		// 所有成員都能讀（D122）；不是成員的人看不到專案。
		const reader = await h.member('qa')
		expect((await h.semantic.impact(h.projectId, opened.id, reader)).affected.map(item => item.id)).toEqual([s.ids.s0])
		expect(await refusal(h.semantic.changes(h.projectId, opened.id, await account()))).toMatchObject({ code: 'project.not_found' })
	})

	it('compares with a given base commit, refuses one that is not a commit of the project, and reads only open change sets (24 §1)', async () => {
		const s = spec()
		const h = await harness(s.prepare)
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '指定基準' }, pm)
		const first = await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: s.ids.r0, data: { statement: '第一次' } }], expectedRevisions: { [s.ids.r0]: await revisionOf(h, opened.id, s.ids.r0, pm) } }, pm)
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: s.ids.r1, data: { statement: '第二次' } }], expectedRevisions: { [s.ids.r1]: await revisionOf(h, opened.id, s.ids.r1, pm) } }, pm)
		// 和第一次寫入之後比：只有第二次的修改（例如「自上次確認以來」，D152）。
		const since = await h.semantic.impact(h.projectId, opened.id, pm, { base: first.changeSet.headCommit })
		expect(since).toMatchObject({ base: first.changeSet.headCommit, sources: [{ id: s.ids.r1, status: 'modified' }], affected: [{ id: s.ids.s1 }] })
		expect((await h.semantic.changes(h.projectId, opened.id, pm)).nodes.map(node => node.id).sort()).toEqual([s.ids.r0, s.ids.r1].sort())
		// 分頁（和大綱一樣的 limit、cursor），帶總數（24 §1：上下文大小）。
		const firstPage = await h.semantic.changes(h.projectId, opened.id, pm, { limit: 1 })
		expect(firstPage).toMatchObject({ total: 2, nodes: [expect.anything()], nextCursor: expect.any(String) })
		const secondPage = await h.semantic.changes(h.projectId, opened.id, pm, { limit: 1, cursor: firstPage.nextCursor! })
		expect(secondPage).toMatchObject({ total: 2, nodes: [expect.anything()] })
		expect(secondPage.nextCursor).toBeUndefined()
		expect([...firstPage.nodes, ...secondPage.nodes].map(node => node.id).sort()).toEqual([s.ids.r0, s.ids.r1].sort())
		const affectedPage = await h.semantic.impact(h.projectId, opened.id, pm, { limit: 1 })
		expect(affectedPage).toMatchObject({ totalAffected: 2, totalSources: 2, affected: [expect.anything()], nextCursor: expect.any(String) })
		const affectedRest = await h.semantic.impact(h.projectId, opened.id, pm, { limit: 1, cursor: affectedPage.nextCursor! })
		expect([...affectedPage.affected, ...affectedRest.affected].map(item => item.id).sort()).toEqual([s.ids.s0, s.ids.s1].sort())
		expect(affectedRest.nextCursor).toBeUndefined()
		expect(await refusal(h.semantic.changes(h.projectId, opened.id, pm, { cursor: 'no-mark' }))).toMatchObject({ code: 'semantic.invalid_cursor' })
		for (const bad of ['HEAD', 'main', '0'.repeat(40), `${first.changeSet.headCommit}^`])
			expect(await refusal(h.semantic.changes(h.projectId, opened.id, pm, { base: bad })), bad).toMatchObject({ code: 'change_set.invalid_base' })
		await h.service.abandon(h.projectId, opened.id, pm)
		expect(await refusal(h.semantic.impact(h.projectId, opened.id, pm))).toMatchObject({ code: 'change_set.closed' })
	})

	it('leaves a conflicted resource out until it is resolved, and lists the conflict (23 §4, D230)', async () => {
		const s = spec()
		const h = await harness(s.prepare)
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '衝突' }, pm)
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: s.ids.r0, data: { statement: '我方' } }], expectedRevisions: { [s.ids.r0]: await revisionOf(h, opened.id, s.ids.r0, pm) } }, pm)
		expect((await h.semantic.impact(h.projectId, opened.id, pm)).affected.map(item => item.id)).toEqual([s.ids.s0])
		await pushToRemote(h.remote, workspace => s.writeRule(workspace, s.ids.r0, '目標分支改了 r0'))
		await h.fetcher.fetchNow(h.projectId)
		// 同步之後 base 是目標分支的新 commit，衝突中的 r0 是目標分支的版本：這個變更集對 r0 的修改還不在 head 裡。
		const conflicted = await h.semantic.impact(h.projectId, opened.id, pm)
		expect(conflicted.changeSet.conflicts).toEqual([{ path: `semantic/rules/${s.ids.r0}.json`, kind: 'rule', key: s.ids.r0 }])
		expect(conflicted).toMatchObject({ sources: [], affected: [] })
		expect((await h.semantic.changes(h.projectId, opened.id, pm)).nodes).toEqual([])
		// 帶目標版本的 revision 寫回我方的 Rule：衝突解決，r0 的修改回到 diff，s0 又受影響。
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: s.ids.r0, data: { statement: '我方' } }], expectedRevisions: { [s.ids.r0]: await revisionOf(h, opened.id, s.ids.r0, pm) } }, pm)
		const resolved = await h.semantic.impact(h.projectId, opened.id, pm)
		expect(resolved).toMatchObject({ changeSet: { conflicts: [] }, sources: [{ id: s.ids.r0 }], affected: [{ id: s.ids.s0 }] })
	})

	it('lists only the change set\'s own modifications since a confirmation point, not what a sync brought in (D152, 21 §5〔推得〕)', async () => {
		const s = spec()
		const h = await harness(s.prepare)
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '確認之後' }, pm)
		const confirmed = await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: s.ids.r0, data: { statement: '確認時的內容' } }], expectedRevisions: { [s.ids.r0]: await revisionOf(h, opened.id, s.ids.r0, pm) } }, pm)
		// P1-14 確認時記下 base 和 head。
		const since = { base: confirmed.changeSet.baseCommit, head: confirmed.changeSet.headCommit }
		// 目標分支改了 sf 的標題（別的檔案，沒有衝突），同步進來。
		await pushToRemote(h.remote, async (workspace) => {
			const path = join(workspace, 'semantic', 'scenarios', `${s.ids.sf}.json`)
			await writeFile(path, resourceJsonBytes({ id: s.ids.sf, title: '目標分支改了標題', given: [], when: [{ text: [{ text: '開' }] }], then: [{ text: [{ text: '看到' }] }], demonstrates: [s.ids.featureId] }))
		})
		await h.fetcher.fetchNow(h.projectId)
		const synced = await h.service.get(h.projectId, opened.id, pm)
		expect(synced.baseCommit).not.toBe(since.base)
		expect(await h.semantic.impact(h.projectId, opened.id, pm, { since })).toMatchObject({ since, sources: [], affected: [] })
		expect((await h.semantic.changes(h.projectId, opened.id, pm, { since })).nodes).toEqual([])
		// 單純用 base 比較確認時的 head，會看到同步帶進來的 sf。
		expect((await h.semantic.changes(h.projectId, opened.id, pm, { base: since.head })).nodes.map(node => node.id)).toEqual([s.ids.sf])
		// 確認之後變更集又改了 r1：只列 r1。
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: s.ids.r1, data: { statement: '確認之後改的' } }], expectedRevisions: { [s.ids.r1]: await revisionOf(h, opened.id, s.ids.r1, pm) } }, pm)
		expect(await h.semantic.impact(h.projectId, opened.id, pm, { since })).toMatchObject({ sources: [{ id: s.ids.r1, status: 'modified' }], affected: [{ id: s.ids.s1 }] })
		expect(await refusal(h.semantic.changes(h.projectId, opened.id, pm, { since: { base: since.base, head: 'HEAD' } }))).toMatchObject({ code: 'change_set.invalid_base' })
	})

	it('leaves an unresolved conflicted resource out of the changes since a confirmation, and lists it after it is resolved with different content (D152, D230)', async () => {
		const s = spec()
		const h = await harness(s.prepare)
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '確認之後衝突' }, pm)
		const confirmed = await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: s.ids.r0, data: { statement: '確認時的內容' } }], expectedRevisions: { [s.ids.r0]: await revisionOf(h, opened.id, s.ids.r0, pm) } }, pm)
		const since = { base: confirmed.changeSet.baseCommit, head: confirmed.changeSet.headCommit }
		// 目標分支改了同一條 Rule：同步時衝突，worktree 裡是目標分支的版本。
		await pushToRemote(h.remote, workspace => s.writeRule(workspace, s.ids.r0, '目標分支改了 r0'))
		await h.fetcher.fetchNow(h.projectId)
		const pending = await h.semantic.impact(h.projectId, opened.id, pm, { since })
		expect(pending.changeSet.conflicts).toEqual([{ path: `semantic/rules/${s.ids.r0}.json`, kind: 'rule', key: s.ids.r0 }])
		expect(pending).toMatchObject({ sources: [], affected: [] })
		expect((await h.semantic.changes(h.projectId, opened.id, pm, { since })).nodes).toEqual([])
		// 解決時寫回確認時的內容：不算確認之後的修改。
		const resolved = await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: s.ids.r0, data: { statement: '確認時的內容' } }], expectedRevisions: { [s.ids.r0]: await revisionOf(h, opened.id, s.ids.r0, pm) } }, pm)
		expect(resolved.changeSet.conflicts).toEqual([])
		expect((await h.semantic.changes(h.projectId, opened.id, pm, { since })).nodes).toEqual([])
		// 之後改成別的內容：列出。
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: s.ids.r0, data: { statement: '確認之後改的' } }], expectedRevisions: { [s.ids.r0]: resolved.resources[0]!.revision } }, pm)
		expect(await h.semantic.impact(h.projectId, opened.id, pm, { since })).toMatchObject({ sources: [{ id: s.ids.r0, status: 'modified' }], affected: [{ id: s.ids.s0 }] })
	})

	// F-01 驗收 (4) 的 Impact 部分：只改 `rank`、搬到另一個 Feature，diff 列出那條 Rule（`reordered`、`movedFrom`），但引用方不受影響
	// （D254、D321，21 §5 的推得）。D152 不重開、仍要核准在 platform-projects-impact-threads.test.ts。
	it('lists a reordered or moved Rule in the changes without affecting its referrers (F-01 acceptance 4; D254, D321)', async () => {
		const s = spec()
		const h = await harness(s.prepare)
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '重排和搬移' }, pm)
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'move', id: s.ids.r1, place: { first: true } }], expectedRevisions: { [s.ids.r1]: await revisionOf(h, opened.id, s.ids.r1, pm) } }, pm)
		expect((await h.semantic.changes(h.projectId, opened.id, pm)).nodes).toEqual([expect.objectContaining({ id: s.ids.r1, status: 'unchanged', affectsReferrers: false, reordered: true, parent: s.ids.featureId })])
		expect((await h.semantic.node(h.projectId, opened.id, s.ids.featureId, pm)).rules!.map(rule => rule.id)).toEqual([s.ids.r1, s.ids.r0])
		expect(await h.semantic.impact(h.projectId, opened.id, pm)).toMatchObject({ affected: [] })
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'move', id: s.ids.r0, parent: s.ids.other }], expectedRevisions: { [s.ids.r0]: await revisionOf(h, opened.id, s.ids.r0, pm) } }, pm)
		const changes = await h.semantic.changes(h.projectId, opened.id, pm)
		expect(changes.nodes.find(node => node.id === s.ids.r0)).toMatchObject({ status: 'unchanged', affectsReferrers: false, movedFrom: s.ids.featureId, parent: s.ids.other })
		expect(await h.semantic.impact(h.projectId, opened.id, pm)).toMatchObject({ affected: [] })
		// 對照：同時改了內容就是修改，s0 受影響。
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: s.ids.r0, data: { statement: '搬過去之後改的' } }], expectedRevisions: { [s.ids.r0]: await revisionOf(h, opened.id, s.ids.r0, pm) } }, pm)
		expect((await h.semantic.impact(h.projectId, opened.id, pm)).affected.map(item => item.id)).toEqual([s.ids.s0])
	})

	it('lists a replaced Asset as modified (D154, D249)', async () => {
		const assetId = generateUuidV7()
		const content = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1])
		const h = await harness(async (workspace) => {
			await mkdir(join(workspace, 'assets', assetId), { recursive: true })
			await writeFile(join(workspace, 'assets', assetId, 'content'), content)
			await writeFile(join(workspace, 'assets', assetId, 'asset.json'), resourceJsonBytes({ id: assetId, name: 'logo.png', mediaType: 'image/png', size: content.length, digest: assetDigest(content) }))
		})
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '換圖' }, pm)
		await h.service.write(h.projectId, opened.id, pm, {
			categories: [ASSET_WRITE_SCOPE],
			run: async engine => engine.assets.replace({ id: assetId, expectedRevision: (await engine.assets.read(assetId))!.revision, mediaType: 'image/png', content: Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 2]) }),
		})
		expect((await h.semantic.changes(h.projectId, opened.id, pm)).nodes).toEqual([expect.objectContaining({ id: assetId, kind: 'asset', status: 'modified', affectsReferrers: true, file: `assets/${assetId}/asset.json` })])
		// 第 1 階段到目前為止沒有能引用 Asset 的資源（P1-07），所以沒有受影響的一方；引用的規則在 impact.test.ts。
		expect(await h.semantic.impact(h.projectId, opened.id, pm)).toMatchObject({ sources: [{ id: assetId, kind: 'asset' }], affected: [] })
	})

	// F-03 的驗收（docs/plan/phase-1.md）：「(2) 不存在擋 merge」「(3) MCP 接受含 `{{ref:}}` 的字串（ID、`tmp:` 代號、名詞 `key`）」
	// 「(6) 被引用的 Rule、名詞改了，引用方在 Impact（D147）」，走變更集服務（MCP 的寫入工具呼叫同一個服務）。規則本身在
	// derived-index.test.ts、impact.test.ts、semantic-fragments.test.ts。
	it('lists the Rule whose statement names a changed Rule or noun in the Impact, and blocks the merge on a reference to a missing node (acceptance; F-03)', async () => {
		const ids = { featureId: generateUuidV7(), r0: generateUuidV7(), r1: generateUuidV7(), coupon: generateUuidV7() }
		const h = await harness(async (workspace) => {
			await mkdir(join(workspace, 'semantic', 'features'), { recursive: true })
			await mkdir(join(workspace, 'semantic', 'rules'), { recursive: true })
			await mkdir(join(workspace, 'semantic', 'nouns'), { recursive: true })
			await writeFile(join(workspace, 'semantic', 'features', `${ids.featureId}.json`), resourceJsonBytes({ id: ids.featureId, title: '變更集', summary: '開、寫、merge', rank: 'a0' }))
			await writeFile(join(workspace, 'semantic', 'nouns', `${ids.coupon}.json`), resourceJsonBytes({ id: ids.coupon, key: 'coupon', title: '折價券', definition: [{ text: '可以折抵的券' }] }))
			await writeFile(join(workspace, 'semantic', 'rules', `${ids.r0}.json`), resourceJsonBytes({ id: ids.r0, parent: ids.featureId, rank: 'a2', statement: [{ text: '標題必填' }] }))
			await writeFile(join(workspace, 'semantic', 'rules', `${ids.r1}.json`), resourceJsonBytes({ id: ids.r1, parent: ids.featureId, rank: 'a4', statement: [{ text: '標題的規則見 ' }, { ref: ids.r0 }, { text: '，' }, { ref: ids.coupon }, { text: ' 另計' }] }))
		})
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '文字引用' }, pm)
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: ids.r0, data: { statement: '標題必填，不能只有空白' } }], expectedRevisions: { [ids.r0]: await revisionOf(h, opened.id, ids.r0, pm) } }, pm)
		const impact = await h.semantic.impact(h.projectId, opened.id, pm)
		expect(impact.affected).toEqual([expect.objectContaining({ id: ids.r1, kind: 'rule', category: 'semantic', via: [expect.objectContaining({ changed: ids.r0, relation: 'statement.ref', category: 'structural', path: '/statement/1/ref' })] })])
		// 改名詞（用 key 讀到的那一個）：引用它的 Rule 也在 Impact。
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: ids.coupon, data: { key: 'coupon', title: '優惠券', definition: [{ text: '可以折抵的券' }] } }], expectedRevisions: { [ids.coupon]: await revisionOf(h, opened.id, ids.coupon, pm) } }, pm)
		expect((await h.semantic.impact(h.projectId, opened.id, pm)).affected).toEqual([expect.objectContaining({ id: ids.r1, via: expect.arrayContaining([expect.objectContaining({ changed: ids.coupon, relation: 'statement.ref', path: '/statement/3/ref' })]) })])
		expect((await h.semantic.validate(h.projectId, opened.id, pm)).mergeBlocked).toBe(false)
		// 同一批新建的 Rule 用暫時代號互相引用、用 key 引用名詞，寫進檔案的是 ID；另一條引用不存在的 Rule：寫入成功，回應附上 error，
		// merge 被擋（D110）。
		const missing = generateUuidV7()
		const written = await h.semantic.write(h.projectId, opened.id, { operations: [
			{ op: 'create', kind: 'rule', alias: 'tmp:new', data: { parent: ids.featureId, statement: `依 {{ref:${ids.r1}}} 和 {{ref:Coupon}}` } },
			{ op: 'create', kind: 'rule', alias: 'tmp:see', data: { parent: ids.featureId, statement: `見 {{ref:tmp:new}} 和 {{ref:${missing}}}` } },
		] }, pm)
		const created = written.aliases['tmp:new']!
		expect(written.validation.map(item => [item.level, item.code, item.node, item.path, item.target])).toEqual([['error', 'validation.target_missing', written.aliases['tmp:see'], '/statement/3/ref', missing]])
		expect((await h.semantic.node(h.projectId, opened.id, created, pm)).node).toMatchObject({ data: { statement: [{ text: '依 ' }, { ref: ids.r1, kind: 'rule', display: '標題的規則見 …，優惠券 另計' }, { text: ' 和 ' }, { ref: ids.coupon, kind: 'noun', key: 'coupon', display: '優惠券' }] }, statementText: '依 標題的規則見 …，優惠券 另計 和 優惠券' })
		expect((await h.semantic.node(h.projectId, opened.id, written.aliases['tmp:see']!, pm)).node.data).toMatchObject({ statement: [{ text: '見 ' }, { ref: created }, { text: ' 和 ' }, { ref: missing, display: missing, status: 'missing' }] })
		const report = await h.semantic.validate(h.projectId, opened.id, pm)
		expect(report).toMatchObject({ mergeBlocked: true, summary: { errors: 1 } })
		expect(report.diagnostics.map(item => [item.level, item.code, item.target])).toEqual([['error', 'validation.target_missing', missing]])
	})

	// W-03e 驗收第 8 點（21 §5〔推得：D243、D326〕）：get_impact 附上決策表的行為差異（`decisionTables`），不縮小 affected；給 refs 時沒有比較的基準，
	// 沒有這個欄位。
	it('attaches the behavior difference of a changed decision table to the impact, and leaves it out for refs (W-03e acceptance 8)', async () => {
		const ids = { featureId: generateUuidV7(), rule: generateUuidV7(), scenario: generateUuidV7(), role: generateUuidV7(), admin: generateUuidV7(), guest: generateUuidV7(), table: generateUuidV7(), column: generateUuidV7(), allowed: generateUuidV7(), r1: generateUuidV7(), r2: generateUuidV7() }
		const write = async (workspace: string, path: string, value: unknown) => {
			await mkdir(join(workspace, path, '..'), { recursive: true })
			await writeFile(join(workspace, path), resourceJsonBytes(value))
		}
		const h = await harness(async (workspace) => {
			await write(workspace, `semantic/features/${ids.featureId}.json`, { id: ids.featureId, title: '存取', summary: 'S', rank: 'a0' })
			await write(workspace, `semantic/nouns/${ids.role}.json`, { id: ids.role, key: 'role', title: '角色', definition: [{ text: '使用者的角色' }], type: { type: 'enum', values: [{ id: ids.admin, value: 'admin' }, { id: ids.guest, value: 'guest' }] } })
			await write(workspace, `semantic/rules/${ids.rule}.json`, { id: ids.rule, parent: ids.featureId, rank: 'a2', statement: [{ text: '管理者可以' }], decisionTable: {
				id: ids.table, key: 'access', inputs: [{ id: ids.column, source: { noun: ids.role } }], outputs: [{ id: ids.allowed, key: 'allowed', type: { type: 'boolean' } }], hitPolicy: 'unique',
				rules: [{ id: ids.r1, key: 'admin', when: { [ids.column]: ids.admin }, then: { [ids.allowed]: true } }, { id: ids.r2, key: 'guest', when: { [ids.column]: ids.guest }, then: { [ids.allowed]: false } }],
			} })
			await write(workspace, `semantic/scenarios/${ids.scenario}.json`, { id: ids.scenario, title: '管理者', given: [], when: [{ text: [{ text: '開' }] }], then: [{ text: [{ text: '看到' }] }], demonstrates: [ids.rule] })
		})
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '訪客也可以' }, pm)
		const read = await h.semantic.node(h.projectId, opened.id, ids.rule, pm)
		const table = read.node.data.decisionTable as { rules: { key: string; then: Record<string, unknown> }[] }
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: ids.rule, data: { ...read.node.data, decisionTable: { ...table, rules: table.rules.map(rule => rule.key === 'guest' ? { ...rule, then: { allowed: true } } : rule) } } }], expectedRevisions: { [ids.rule]: read.resource.revision } }, pm)
		const impact = await h.semantic.impact(h.projectId, opened.id, pm)
		expect(impact.affected.map(item => item.id)).toEqual([ids.scenario])
		expect(impact.decisionTables).toEqual({ truncated: [], changes: [expect.objectContaining({ rule: ids.rule, table: ids.table, status: 'complete', differences: [expect.objectContaining({ kind: 'output-changed', shown: ['role=guest'], before: expect.objectContaining({ shown: 'allowed=false' }), after: expect.objectContaining({ shown: 'allowed=true' }) })] })] })
		expect(Object.hasOwn(await h.semantic.impact(h.projectId, opened.id, pm, { refs: [ids.rule] }), 'decisionTables')).toBe(false)
	})

	// P1-24（21 §5〔共識：D250〕，D243 第 3 點、D323）：get_impact 附上改到的 Lifecycle 的行為差異（`lifecycles`），不縮小 affected；給 refs 時沒有比較的
	// 基準，沒有這個欄位。比較本身的驗收在 lifecycle-impact.test.ts。
	it('attaches the behavior difference of a changed Lifecycle to the impact, and leaves it out for refs (P1-24)', async () => {
		const ids = { featureId: generateUuidV7(), rule: generateUuidV7(), lifecycle: generateUuidV7() }
		const door = elementsOf({ subject: { title: '門', summary: '刷卡開門' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } }, events: {} } as never)
		const close = lifecycleIds(door).event('close')
		const write = async (workspace: string, path: string, value: unknown) => {
			await mkdir(join(workspace, path, '..'), { recursive: true })
			await writeFile(join(workspace, path), resourceJsonBytes(value))
		}
		const h = await harness(async (workspace) => {
			await write(workspace, `semantic/features/${ids.featureId}.json`, { id: ids.featureId, title: '門禁', summary: 'S', rank: 'a0' })
			await write(workspace, `semantic/lifecycles/${ids.lifecycle}.json`, { id: ids.lifecycle, ...door })
			await write(workspace, `semantic/rules/${ids.rule}.json`, { id: ids.rule, parent: ids.featureId, rank: 'a2', statement: [{ text: '誰都可以關門' }], anchors: [{ lifecycleId: ids.lifecycle, kind: 'permission', event: close }] })
		})
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '開了就不能關' }, pm)
		const read = await h.semantic.node(h.projectId, opened.id, ids.lifecycle, pm)
		// 開著的門不能再關：`opened` 變成終點，`close` 改從另一個新狀態出發（D349：事件要有轉換用到）。
		const jammed = keyViewOf({ subject: { title: '門', summary: '刷卡開門' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: {}, jammed: { on: { close: 'closed' } } } }, events: {} } as never)
		// 整份寫回、不帶 id：照 D342 依 key 沿用既有元素的 ID。
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: ids.lifecycle, data: jammed as never }], expectedRevisions: { [ids.lifecycle]: read.resource.revision } }, pm)
		const impact = await h.semantic.impact(h.projectId, opened.id, pm)
		expect(impact.affected.map(item => item.id)).toEqual([ids.rule])
		expect(impact.lifecycles).toEqual({ truncated: [], changes: [expect.objectContaining({
			lifecycle: ids.lifecycle,
			status: 'different',
			witness: expect.objectContaining({ events: [expect.objectContaining({ key: 'open' })], fields: ['enabled', 'deadEnd'] }),
			anchors: expect.arrayContaining([expect.objectContaining({ rule: ids.rule, kind: 'permission' })]),
		})] })
		expect(Object.hasOwn(await h.semantic.impact(h.projectId, opened.id, pm, { refs: [ids.rule] }), 'lifecycles')).toBe(false)
	})

	// F-03 (3)、(5)：近似但不合法的標記照文字存、回應附提示（D342）；像 UUID 的文字帶提示、不擋寫入（D324）。兩者都不擋 merge。
	it('answers hints for lookalike markers and ID-like text in the write response, and neither blocks the write or the merge (acceptance 3, 5; D324, D342)', async () => {
		const ids = { featureId: generateUuidV7() }
		const h = await harness(async (workspace) => {
			await mkdir(join(workspace, 'semantic', 'features'), { recursive: true })
			await writeFile(join(workspace, 'semantic', 'features', `${ids.featureId}.json`), resourceJsonBytes({ id: ids.featureId, title: '變更集', summary: '開、寫、merge', rank: 'a0' }))
		})
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '提示' }, pm)
		const pasted = generateUuidV7()
		const written = await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: ids.featureId, statement: `照 ${pasted} 的規則，見 {{REF:${pasted}}}` } }] }, pm)
		const ruleId = written.aliases['tmp:r']!
		expect(written.diagnostics.map(item => [item.level, item.kind, item.code, item.path, item.resource.id])).toEqual([['advisory', 'information', 'semantic.text_looks_like_ref', '/operations/0/data/statement', ruleId]])
		expect(written.validation.map(item => [item.level, item.kind, item.code, item.node, item.path])).toEqual([['advisory', 'information', 'semantic.text_looks_like_id', ruleId, '/statement/0/text']])
		expect((await h.semantic.node(h.projectId, opened.id, ruleId, pm)).node.data.statement).toEqual([{ text: `照 ${pasted} 的規則，見 {{REF:${pasted}}}` }])
		expect((await h.semantic.validate(h.projectId, opened.id, pm)).mergeBlocked).toBe(false)
	})

	// W-08 (e)：沒有標示的數字是 validate 的資訊，寫入回應的 `validation` 會帶到，Rule 的讀取也帶；不擋寫入、不擋 merge（11 §6，D413）。
	it('answers unmarked numbers in the write response and in the Rule read, and does not block the write or the merge (W-08 acceptance (e); D413)', async () => {
		const ids = { featureId: generateUuidV7() }
		const h = await harness(async (workspace) => {
			await mkdir(join(workspace, 'semantic', 'features'), { recursive: true })
			await writeFile(join(workspace, 'semantic', 'features', `${ids.featureId}.json`), resourceJsonBytes({ id: ids.featureId, title: '變更集', summary: '開、寫、merge', rank: 'a0' }))
		})
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '數字' }, pm)
		const written = await h.semantic.write(h.projectId, opened.id, { operations: [
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: ids.featureId, statement: '重試 3 次之後退回（{{plain:23 §5}}），等 {{number:30 秒}}。' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:marked', data: { parent: ids.featureId, statement: '重試 {{number:3 次}}之後退回。' } },
		] }, pm)
		const ruleId = written.aliases['tmp:r']!
		expect(written.diagnostics).toEqual([])
		expect(written.validation.map(item => [item.level, item.kind, item.code, item.node, item.path])).toEqual([['advisory', 'information', 'semantic.text_number_unmarked', ruleId, '/statement/0/text']])
		const read = await h.semantic.node(h.projectId, opened.id, ruleId, pm)
		expect(read.node.statementText).toBe('重試 3 次之後退回（23 §5），等 30 秒。')
		expect(read.unmarkedNumbers).toEqual([{ fragment: 0, numbers: [{ start: 3, text: '3' }] }])
		expect((await h.semantic.validate(h.projectId, opened.id, pm)).mergeBlocked).toBe(false)
	})
})
