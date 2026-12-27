import { randomBytes } from 'node:crypto'

import type { KyselyPlugin, PluginTransformQueryArgs, PluginTransformResultArgs, QueryResult, RootOperationNode, UnknownRow } from 'kysely'
import { describe, expect, it } from 'vitest'

import { AccountService } from '../src/platform/accounts/service'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest } from '../src/platform/database/migrator'
import { ProjectService, type ProjectActor } from '../src/platform/projects/service'
import { DAY_MS, deleteProjectTokens, TokenService, type TokenPolicy } from '../src/platform/projects/tokens'
import { SecretKeyring } from '../src/platform/secret-key'
import { createTestDatabase, TEST_DATABASE_KINDS } from './support/database'

// 驗收依據（P0-16）：操作紀錄和造成它的資料變更在同一個交易裡（22 §4），刪除專案時專案的紀錄跟著刪掉（29 §7）；停用帳號
// 讓 token 一起失效（29 §2），建立 token 和停用帳號依序執行（P0-07 F3）。只在 PostgreSQL 上測：列鎖讓交易真的交錯，
// SQLite 的 `BEGIN IMMEDIATE` 讓寫入本來就依序執行。兩條連線，用 Kysely plugin 讓一邊停在某個敘述之後，另一邊在這時候
// 開始，重現 review 找到的交錯。

/** 讓第一個符合 `match` 的敘述回傳之前停住，直到 `release()`。 */
function pauseAfter(match: (node: RootOperationNode) => boolean) {
	const ids = new WeakSet<object>()
	let armed = true
	let release!: () => void
	const gate = new Promise<void>((resolve) => { release = resolve })
	let reached!: () => void
	const hit = new Promise<void>((resolve) => { reached = resolve })
	const plugin: KyselyPlugin = {
		transformQuery(args: PluginTransformQueryArgs) {
			if (armed && match(args.node)) ids.add(args.queryId)
			return args.node
		},
		async transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
			if (armed && ids.has(args.queryId)) {
				armed = false
				reached()
				await gate
			}
			return args.result
		},
	}
	return { plugin, release, hit }
}

type TableNode = { table?: { table?: { identifier?: { name?: string } } }; from?: { froms?: { table?: { identifier?: { name?: string } } }[] } }
const tableOf = (node: RootOperationNode): string | undefined => (node as TableNode).table?.table?.identifier?.name ?? (node as TableNode).from?.froms?.[0]?.table?.identifier?.name
const settle = (promise: Promise<unknown>, label: string) => promise.then(() => label, (error: unknown) => `${label} failed: ${error instanceof Error ? error.message : String(error)}`)
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const policy: TokenPolicy = { tokenMaxLifetimeDays: 365, personalTokenElevatedPermissions: 'allow' }

describe.runIf(TEST_DATABASE_KINDS.includes('postgres'))('operation log under concurrent transactions on postgres', () => {
	async function setup() {
		const target = await createTestDatabase('postgres')
		const first: PlatformDatabase = await target.open()
		const second: PlatformDatabase = await target.open()
		await migrateToLatest(first, PLATFORM_MIGRATIONS)
		const accounts = new AccountService({ db: first.db, signer: SecretKeyring.fromKeys(randomBytes(32)).sessions, policy: { passwordMinLength: 12, signInRateLimit: { maxAttempts: 10, windowSeconds: 60 } } })
		const projects = new ProjectService({ db: first.db, policy: { projectCreators: 'admins' } })
		const admin = (await accounts.createAccount({ username: 'adm', admin: true }, { kind: 'system' })).account
		const user = (await accounts.createAccount({ username: 'usr' }, { kind: 'system' })).account
		const adminActor: ProjectActor = { kind: 'account', accountId: admin.id }
		const userActor: ProjectActor = { kind: 'account', accountId: user.id }
		return { target, first, second, accounts, projects, admin, user, adminActor, userActor }
	}

	it('serializes creating a token with deactivating its owner, without a deadlock: one lock order, account before project (29 §2, P0-07 F3)', async () => {
		const { target, first, second, accounts, projects, user, adminActor, userActor } = await setup()
		try {
			const { project } = await projects.createProject({ name: 'P', slug: 'p-order', assignments: [{ accountId: user.id, templates: ['project-admin', 'ux'] }] }, adminActor)
			// 建立 token 停在鎖住專案那一列之後；這時停用帳號開始（鎖帳號、再鎖他所屬的專案）。
			const pause = pauseAfter(node => node.kind === 'UpdateQueryNode' && tableOf(node) === 'projects')
			const tokens = new TokenService({ db: second.db.withPlugin(pause.plugin), projects, policy: () => policy, workspacePersonalTokenPolicy: async () => 'allow' })
			const creating = settle(tokens.create(project.slug, { name: 'T', type: 'agent', expiresAt: Date.now() + DAY_MS }, userActor), 'created')
			await pause.hit
			const deactivating = settle(accounts.deactivate(user.id, adminActor), 'deactivated')
			await wait(300)
			pause.release()
			const outcomes = await Promise.all([creating, deactivating])
			expect(outcomes.join(' | ')).not.toMatch(/deadlock/iu)
			expect(outcomes).toEqual(['created', 'deactivated'])
			// 建立在前，停用撤銷了它（29 §2），也記進專案的操作紀錄。
			const rows = await first.db.selectFrom('project_tokens').select(['revoked_reason']).where('account_id', '=', user.id).execute()
			expect(rows).toEqual([{ revoked_reason: 'account_deactivated' }])
		}
		finally {
			await target.dispose()
		}
	}, 30_000)

	it('leaves no project-scoped record behind when a deactivation races the end of a deletion (29 §7)', async () => {
		const { target, first, second, accounts, projects, admin, user, adminActor, userActor } = await setup()
		try {
			const { project } = await projects.createProject({ name: 'Gone', slug: 'gone', assignments: [{ accountId: user.id, templates: ['project-admin'] }, { accountId: admin.id, templates: ['project-admin'] }] }, adminActor)
			const tokens = new TokenService({ db: first.db, projects, policy: () => policy, workspacePersonalTokenPolicy: async () => 'allow' })
			await tokens.create(project.slug, { name: 'T', type: 'agent', expiresAt: Date.now() + DAY_MS }, userActor)
			await projects.archive(project.slug, adminActor)
			await projects.beginDelete(project.slug, { confirmName: 'Gone' }, adminActor)
			// 刪除停在刪掉 token 之後、刪掉專案的紀錄之前；這時停用帳號開始。
			const pause = pauseAfter(node => node.kind === 'DeleteQueryNode' && tableOf(node) === 'project_tokens')
			const deleter = new ProjectService({ db: second.db.withPlugin(pause.plugin), policy: { projectCreators: 'admins' } })
			const finishing = settle(deleter.finishDelete(project.id, adminActor, {}, [deleteProjectTokens]), 'deleted')
			await pause.hit
			const deactivating = settle(accounts.deactivate(user.id, adminActor), 'deactivated')
			await wait(300)
			pause.release()
			expect(await Promise.all([finishing, deactivating])).toEqual(['deleted', 'deactivated'])
			expect(await first.db.selectFrom('projects').select('id').where('id', '=', project.id).executeTakeFirst()).toBeUndefined()
			expect(await first.db.selectFrom('audit_log').select(['action']).where('project_id', '=', project.id).where('scope', '=', 'project').execute()).toEqual([])
		}
		finally {
			await target.dispose()
		}
	}, 30_000)

	it('lets only one of two interleaved revocations succeed: the later one waits, then finds the token finished (D545 (7))', async () => {
		const { target, first, second, projects, user, adminActor, userActor } = await setup()
		try {
			const { project } = await projects.createProject({ name: 'Race', slug: 'race', assignments: [{ accountId: user.id, templates: ['project-admin'] }] }, adminActor)
			const tokens = new TokenService({ db: first.db, projects, policy: () => policy, workspacePersonalTokenPolicy: async () => 'allow' })
			const created = await tokens.create(project.slug, { name: 'Twice', type: 'agent', expiresAt: Date.now() + DAY_MS }, userActor)
			// 第一次撤銷停在寫進 `revoked_at` 之後、commit 之前；第二次這時開始。
			const pause = pauseAfter(node => node.kind === 'UpdateQueryNode' && tableOf(node) === 'project_tokens')
			const paused = new TokenService({ db: second.db.withPlugin(pause.plugin), projects, policy: () => policy, workspacePersonalTokenPolicy: async () => 'allow' })
			const earlier = settle(paused.revoke(project.slug, created.token.id, userActor), 'revoked')
			await pause.hit
			const later = tokens.revoke(project.slug, created.token.id, { kind: 'cli', label: 'ops' }).then(() => 'revoked', (error: { code?: string }) => error.code)
			await wait(200)
			pause.release()
			expect(await Promise.all([earlier, later])).toEqual(['revoked', 'token.not_active'])
			const revocations = await first.db.selectFrom('audit_log').select(['details']).where('project_id', '=', project.id).where('action', '=', 'project.token_revoked').execute()
			expect(revocations.map(row => JSON.parse(row.details!).reason)).toEqual(['owner'])
		}
		finally {
			await target.dispose()
		}
	}, 30_000)

	it('records a revocation once when two transactions revoke the same token at the same time (22 §1.2, D199)', async () => {
		const { target, first, second, projects, user, adminActor, userActor } = await setup()
		try {
			const { project } = await projects.createProject({ name: 'Twice', slug: 'twice', assignments: [{ accountId: user.id, templates: ['project-admin'] }] }, adminActor)
			const tokens = new TokenService({ db: first.db, projects, policy: () => policy, workspacePersonalTokenPolicy: async () => 'allow' })
			const created = await tokens.create(project.slug, { name: 'Long', type: 'personal', expiresAt: Date.now() + 300 * DAY_MS }, userActor)
			// 最長效期的撤銷停在選出 token 之後；這時擁有者自己撤銷了它。
			const pause = pauseAfter(node => node.kind === 'SelectQueryNode' && tableOf(node) === 'project_tokens')
			const lowered = new TokenService({ db: second.db.withPlugin(pause.plugin), projects, policy: () => ({ ...policy, tokenMaxLifetimeDays: 30 }), workspacePersonalTokenPolicy: async () => 'allow' })
			const sweeping = lowered.revokeOverLifetime(project.id)
			await pause.hit
			await tokens.revoke(project.slug, created.token.id, userActor)
			pause.release()
			expect(await sweeping).toEqual([])
			const revocations = await first.db.selectFrom('audit_log').select(['details']).where('project_id', '=', project.id).where('action', '=', 'project.token_revoked').execute()
			expect(revocations.map(row => JSON.parse(row.details!).reason)).toEqual(['owner'])
		}
		finally {
			await target.dispose()
		}
	}, 30_000)
})
