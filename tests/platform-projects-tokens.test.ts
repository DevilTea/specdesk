import { randomBytes } from 'node:crypto'

import type { KyselyPlugin, PluginTransformQueryArgs, PluginTransformResultArgs, QueryResult, RootOperationNode, UnknownRow } from 'kysely'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { listAudit } from '../src/platform/accounts/audit'
import { PROJECT_TOKEN_PATTERN } from '../src/platform/accounts/secrets'
import { AccountService } from '../src/platform/accounts/service'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest } from '../src/platform/database/migrator'
import { AGENT_TOKEN_UNGRANTABLE_KEYS, PROJECT_PERMISSION_KEYS, ROLE_TEMPLATES } from '../src/platform/projects/permissions'
import { ProjectService, type ProjectActor } from '../src/platform/projects/service'
import { DAY_MS, deleteProjectTokens, TokenService, tokenPermissions, type TokenPolicy } from '../src/platform/projects/tokens'
import { SecretKeyring } from '../src/platform/secret-key'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'

// 驗收依據（P0-07）：22 §1.2（token 只屬於一個專案和一個帳號；兩種類型建立時決定；Agent token 強制扣掉不能授予
// Agent token 的權限；個人 token 可以帶，政策可以禁止、關掉之後既有 token 立即失效；權限上限是本人目前的職責，每次請求
// 重新計算；被移出專案或帳號停用時撤銷、不會回來；限定職責 D179；到期日 D186），D198（權限建立時選定、之後可以調整，
// 本人拿到新職責不會變大）、D199（調低最長效期時撤銷，調回來也不會恢復）、D200（專案管理者撤銷成員的 token），29 §2、
// §4（最長效期，D192 預設 365 天）、§8 與 D197（封存時不能發 token、只能縮小和撤銷），D85、D123、D166。
// SQLite 和 PostgreSQL 跑同一份。

const CLI: ProjectActor = { kind: 'cli', label: 'tester' }

describe.each(TEST_DATABASE_KINDS)('project tokens on %s', (kind) => {
	let target: TestDatabaseTarget
	let database: PlatformDatabase
	let accounts: AccountService
	let projects: ProjectService
	let tokens: TokenService
	/** 測試的時鐘：真實時間加上 `shift`（專案服務用真實時間記成員加入的時間）。 */
	let shift = 0
	const clock = () => Date.now() + shift
	const policy: { -readonly [K in keyof TokenPolicy]: TokenPolicy[K] } = { tokenMaxLifetimeDays: 365, personalTokenElevatedPermissions: 'allow' }
	let workspacePolicy: 'allow' | 'deny' | 'throw' = 'allow'

	beforeAll(async () => {
		target = await createTestDatabase(kind)
		database = await target.open()
		await migrateToLatest(database, PLATFORM_MIGRATIONS)
		accounts = new AccountService({ db: database.db, signer: SecretKeyring.fromKeys(randomBytes(32)).sessions, policy: { passwordMinLength: 12, signInRateLimit: { maxAttempts: 10, windowSeconds: 60 } } })
		projects = new ProjectService({ db: database.db, policy: { projectCreators: 'everyone' } })
		tokens = new TokenService({
			db: database.db,
			projects,
			policy: () => policy,
			workspacePersonalTokenPolicy: async () => {
				if (workspacePolicy === 'throw') throw new Error('cannot read the default branch')
				return workspacePolicy
			},
			now: clock,
		})
	})

	afterAll(async () => {
		await target.dispose()
	})

	const unique = () => randomBytes(4).toString('hex')

	async function account(): Promise<Readonly<{ id: string; actor: ProjectActor }>> {
		const created = await accounts.createAccount({ username: `u-${unique()}` }, { kind: 'system' })
		return { id: created.account.id, actor: { kind: 'account', accountId: created.account.id } }
	}

	/** 一個專案，`owner` 擁有全部的範本職責（含專案管理）。 */
	async function project(): Promise<Readonly<{ id: string; slug: string; owner: Awaited<ReturnType<typeof account>>; roleId: (name: string) => string }>> {
		const owner = await account()
		const created = await projects.createProject({ name: 'Tokens', slug: `t-${unique()}`, assignments: [{ accountId: owner.id, templates: ['pm', 'ux', 'frontend', 'backend', 'qa', 'release', 'project-settings', 'project-admin'] }] }, CLI)
		const roles = created.roles
		return { id: created.project.id, slug: created.project.slug, owner, roleId: name => roles.find(role => role.name === name)!.id }
	}

	const inDays = (days: number) => clock() + days * DAY_MS
	const create = (projectId: string, actor: ProjectActor, input: Readonly<Record<string, unknown>>) => tokens.create(projectId, { name: 'Claude Code on my laptop', expiresAt: inDays(30), ...input } as Parameters<TokenService['create']>[1], actor)
	const permissionsOf = async (presented: string, projectId: string) => {
		const result = await tokens.authenticate(presented, projectId)
		return result.ok ? result.identity.permissions : result.reason
	}
	const ungrantable = (keys: readonly string[] | string) => typeof keys === 'string' ? [] : keys.filter(key => (AGENT_TOKEN_UNGRANTABLE_KEYS as readonly string[]).includes(key))

	describe('Agent tokens never hold approve, finalize, process or project-admin keys (22 §1.2, D85, D179)', () => {
		it('subtracts them from an Agent token of a member holding every key', async () => {
			const p = await project()
			const created = await create(p.id, p.owner.actor, { type: 'agent' })
			const held = await permissionsOf(created.secret, p.id)
			expect(held).not.toBe('inactive')
			expect(ungrantable(held)).toEqual([])
			// 撰寫和正式交付可以給 Agent token。
			expect(held).toContain('api.write')
			expect(held).toContain('handoff.deliver')
			expect(created.token.permissions).toEqual(held)
			// 個人 token 沒有明確選時也不帶那些權限（D198）；明確選了才有（政策允許時）。
			const personal = await create(p.id, p.owner.actor, { type: 'personal' })
			expect(ungrantable(await permissionsOf(personal.secret, p.id))).toEqual([])
			const elevated = await create(p.id, p.owner.actor, { type: 'personal', permissions: [...PROJECT_PERMISSION_KEYS] })
			expect(await permissionsOf(elevated.secret, p.id)).toEqual(PROJECT_PERMISSION_KEYS)
		})

		it('refuses them at creation, by narrowing or through roles, and a role edited later still cannot give them', async () => {
			const p = await project()
			for (const key of AGENT_TOKEN_UNGRANTABLE_KEYS)
				await expect(create(p.id, p.owner.actor, { type: 'agent', permissions: ['api.write', key] })).rejects.toMatchObject({ code: 'token.agent_ungrantable' })
			// 限定成只有專案管理的職責：上限扣掉之後什麼都沒有。
			const adminOnly = await create(p.id, p.owner.actor, { type: 'agent', roleIds: [p.roleId('專案管理')] })
			expect(await permissionsOf(adminOnly.secret, p.id)).toEqual([])
			// 限定成 UX：只有 UX 的撰寫，沒有 UX 範本裡的核准和定案。
			const ux = await create(p.id, p.owner.actor, { type: 'agent', roleIds: [p.roleId('UX')] })
			expect(await permissionsOf(ux.secret, p.id)).toEqual(['semantic.write', 'sketch.write', 'ui.write', 'design-system.write', 'dictionary.write'])
			// 建立之後把核准、merge、專案管理和別的撰寫權限加進 UX 職責：限定職責的 token 不會跟著變（D198）。
			await projects.updateRole(p.id, p.roleId('UX'), { permissions: [...PROJECT_PERMISSION_KEYS] }, CLI)
			expect(await permissionsOf(ux.secret, p.id)).toEqual(['semantic.write', 'sketch.write', 'ui.write', 'design-system.write', 'dictionary.write'])
			// 調整時也加不進去。
			await expect(tokens.update(p.id, ux.token.id, { permissions: ['ui.write', 'ui.approve'] }, p.owner.actor)).rejects.toMatchObject({ code: 'token.agent_ungrantable' })
			expect(await permissionsOf(ux.secret, p.id)).toEqual(['semantic.write', 'sketch.write', 'ui.write', 'design-system.write', 'dictionary.write'])
		})

		it('classifies every permission key explicitly as grantable or not to an Agent token, so a new key needs a decision (22 §1.1, §1.2)', () => {
			// 新增權限 key 時，這張表要一起更新：不能授予 Agent token 的 key 不會因為忘記加進清單就變成可以授予。
			const classification: Readonly<Record<string, 'grantable' | 'ungrantable'>> = {
				...Object.fromEntries(['topic', 'semantic', 'sketch', 'ui', 'design-system', 'dictionary', 'api', 'test', 'fixture', 'config'].flatMap(category => [
					[`${category}.write`, 'grantable'],
					[`${category}.approve`, 'ungrantable'],
					[`${category}.finalize`, 'ungrantable'],
				])),
				'changeset.merge': 'ungrantable',
				'branch.merge': 'ungrantable',
				'branch.create': 'ungrantable',
				'release.tag': 'ungrantable',
				'handoff.deliver': 'grantable',
				'project.admin': 'ungrantable',
			}
			expect([...PROJECT_PERMISSION_KEYS].sort()).toEqual(Object.keys(classification).sort())
			expect([...AGENT_TOKEN_UNGRANTABLE_KEYS].sort()).toEqual(Object.keys(classification).filter(key => classification[key] === 'ungrantable').sort())
			// 範本裡出現的 key 也都分類過。
			for (const template of ROLE_TEMPLATES) for (const key of template.permissions) expect(classification[key], key).toBeDefined()
		})

		it('computes the cap with tokenPermissions for any input', () => {
			const all = [...PROJECT_PERMISSION_KEYS]
			expect(ungrantable(tokenPermissions({ type: 'agent', memberPermissions: all, elevatedAllowed: true }))).toEqual([])
			expect(ungrantable(tokenPermissions({ type: 'agent', memberPermissions: all, scopedRolePermissions: all, selected: all, elevatedAllowed: true }))).toEqual([])
			expect(tokenPermissions({ type: 'personal', memberPermissions: all, elevatedAllowed: true })).toEqual(all)
			expect(ungrantable(tokenPermissions({ type: 'personal', memberPermissions: all, elevatedAllowed: false }))).toEqual([])
		})
	})

	describe('role-scoped Agent tokens and narrowing (D179, 22 §1.2)', () => {
		it('caps a role-scoped token at the union of the chosen roles the owner still holds', async () => {
			const p = await project()
			const both = await create(p.id, p.owner.actor, { type: 'agent', roleIds: [p.roleId('QA'), p.roleId('後端')] })
			expect(both.token.roleIds).toEqual([p.roleId('QA'), p.roleId('後端')].sort())
			expect(await permissionsOf(both.secret, p.id)).toEqual(['semantic.write', 'api.write', 'test.write', 'fixture.write'])
			// 擁有者失去 QA：上限只剩後端。只有 QA 給的 test.write 失效；QA 和後端都給的 semantic.write、fixture.write 照樣算（D450）。
			const roles = (await projects.membership(p.id, p.owner.id))!.roleIds.filter(id => id !== p.roleId('QA'))
			await projects.setMemberRoles(p.id, p.owner.id, roles, CLI)
			const identity = await tokens.authenticate(both.secret, p.id)
			expect(identity.ok && identity.identity.roleIds).toEqual([p.roleId('後端')])
			expect(identity.ok && identity.identity.permissions).toEqual(['semantic.write', 'api.write', 'fixture.write'])
			// 職責被刪掉：不會退回成擁有者的全部權限。
			await projects.deleteRole(p.id, p.roleId('後端'), CLI)
			expect(await permissionsOf(both.secret, p.id)).toEqual([])
		})

		it('refuses roles the owner does not hold, roles on a personal token, and an empty role list', async () => {
			const p = await project()
			const member = await account()
			await projects.addMember(p.id, { accountId: member.id, roleIds: [p.roleId('PM')] }, CLI)
			await expect(create(p.id, member.actor, { type: 'agent', roleIds: [p.roleId('UX')] })).rejects.toMatchObject({ code: 'token.role_not_held' })
			await expect(create(p.id, member.actor, { type: 'personal', roleIds: [p.roleId('PM')] })).rejects.toMatchObject({ code: 'token.invalid_roles' })
			await expect(create(p.id, member.actor, { type: 'agent', roleIds: [] })).rejects.toMatchObject({ code: 'token.invalid_roles' })
		})

		it('stores an explicit permission set: never beyond the ceiling, never growing with new roles (D198)', async () => {
			const p = await project()
			const member = await account()
			await projects.addMember(p.id, { accountId: member.id, roleIds: [p.roleId('後端')] }, CLI)
			await expect(create(p.id, member.actor, { type: 'agent', permissions: ['api.write', 'ui.write'] })).rejects.toMatchObject({ code: 'token.permission_exceeds_cap' })
			await expect(create(p.id, member.actor, { type: 'agent', permissions: ['nope.write'] })).rejects.toMatchObject({ code: 'token.unknown_permission' })
			const narrowed = await create(p.id, member.actor, { type: 'agent', permissions: ['api.write'] })
			expect(narrowed.token.selected).toEqual(['api.write'])
			expect(await permissionsOf(narrowed.secret, p.id)).toEqual(['api.write'])
			// 沒有明確選的 token 也存下當時的上限（能授予 Agent token 的部分），本人多拿到 UX 不會變大。
			const full = await create(p.id, member.actor, { type: 'agent' })
			expect(full.token.selected).toEqual(['semantic.write', 'api.write', 'fixture.write'])
			await projects.setMemberRoles(p.id, member.id, [p.roleId('後端'), p.roleId('UX')], CLI)
			expect(await permissionsOf(narrowed.secret, p.id)).toEqual(['api.write'])
			expect(await permissionsOf(full.secret, p.id)).toEqual(['semantic.write', 'api.write', 'fixture.write'])
			// 擁有者失去後端：交集跟著上限縮小（選定的權限照舊存著）。
			await projects.setMemberRoles(p.id, member.id, [p.roleId('UX')], CLI)
			expect(await permissionsOf(narrowed.secret, p.id)).toEqual([])
			expect(await permissionsOf(full.secret, p.id)).toEqual(['semantic.write'])
		})
	})

	describe('per-request recompute (22 §1.2, 29 §2)', () => {
		it('ends a token when its owner is removed, and re-adding the owner brings it back no more', async () => {
			const p = await project()
			const member = await account()
			await projects.addMember(p.id, { accountId: member.id, roleIds: [p.roleId('後端')] }, CLI)
			const created = await create(p.id, member.actor, { type: 'agent' })
			expect(await permissionsOf(created.secret, p.id)).toContain('api.write')
			await projects.removeMember(p.id, member.id, CLI)
			expect(await permissionsOf(created.secret, p.id)).toBe('revoked')
			await new Promise(resolve => setTimeout(resolve, 2))
			await projects.addMember(p.id, { accountId: member.id, roleIds: [p.roleId('後端')] }, CLI)
			expect(await permissionsOf(created.secret, p.id)).toBe('revoked')
			expect((await tokens.list(p.id, member.actor))[0]).toMatchObject({ id: created.token.id, status: 'revoked', revokedReason: 'member_removed', permissions: [] })
			// 第二道防線：就算撤銷沒有寫進去（例如資料被手動改過），重新加入之前發的 token 也不能用。
			await database.db.updateTable('project_tokens').set({ revoked_at: null, revoked_by: null, revoked_reason: null }).where('id', '=', created.token.id).execute()
			expect(await permissionsOf(created.secret, p.id)).toBe('inactive')
			const fresh = await create(p.id, member.actor, { type: 'agent' })
			expect(await permissionsOf(fresh.secret, p.id)).toContain('api.write')
		})

		it('ends a token when its owner is deactivated, and a restore brings none back (29 §2)', async () => {
			const p = await project()
			const member = await account()
			await projects.addMember(p.id, { accountId: member.id, roleIds: [p.roleId('後端')] }, CLI)
			const created = await create(p.id, member.actor, { type: 'personal' })
			await accounts.deactivate(member.id, { kind: 'system' })
			expect(await permissionsOf(created.secret, p.id)).toBe('revoked')
			await accounts.restore(member.id, { kind: 'system' })
			expect(await permissionsOf(created.secret, p.id)).toBe('revoked')
			// 第二道防線：撤銷的紀錄不見了，停用之前發的 token 照樣不能用。
			await database.db.updateTable('project_tokens').set({ revoked_at: null, revoked_by: null, revoked_reason: null }).where('id', '=', created.token.id).execute()
			expect(await permissionsOf(created.secret, p.id)).toBe('inactive')
			await new Promise(resolve => setTimeout(resolve, 2))
			const fresh = await create(p.id, member.actor, { type: 'personal', permissions: ['api.write', 'api.approve'] })
			expect(await permissionsOf(fresh.secret, p.id)).toEqual(['api.write', 'api.approve'])
		})

		it('loses a key with the role that gave it', async () => {
			const p = await project()
			const member = await account()
			await projects.addMember(p.id, { accountId: member.id, roleIds: [p.roleId('後端'), p.roleId('專案設定')] }, CLI)
			const created = await create(p.id, member.actor, { type: 'agent' })
			expect(await permissionsOf(created.secret, p.id)).toContain('config.write')
			await projects.setMemberRoles(p.id, member.id, [p.roleId('後端')], CLI)
			expect(await permissionsOf(created.secret, p.id)).not.toContain('config.write')
		})
	})

	describe('expiry and the platform maximum lifetime (D186, D192)', () => {
		it('needs an expiry in the future within the maximum lifetime', async () => {
			const p = await project()
			await expect(tokens.create(p.id, { name: 'x', type: 'agent', expiresAt: undefined }, p.owner.actor)).rejects.toMatchObject({ code: 'token.invalid_expiry' })
			await expect(create(p.id, p.owner.actor, { type: 'agent', expiresAt: clock() - 1 })).rejects.toMatchObject({ code: 'token.invalid_expiry' })
			await expect(create(p.id, p.owner.actor, { type: 'agent', expiresAt: inDays(365) + 60_000 })).rejects.toMatchObject({ code: 'token.expiry_too_long' })
			expect((await create(p.id, p.owner.actor, { type: 'agent', expiresAt: inDays(365) })).token.status).toBe('active')
		})

		it('refuses an expired token, and lowering the maximum revokes the over-long ones for good, measured by total lifetime (D199, D450)', async () => {
			const p = await project()
			const short = await create(p.id, p.owner.actor, { type: 'agent', expiresAt: inDays(2) })
			const long = await create(p.id, p.owner.actor, { type: 'agent', expiresAt: inDays(300) })
			const fits = await create(p.id, p.owner.actor, { type: 'agent', expiresAt: inDays(20) })
			// 總效期 32 天；過了 2 天之後剩不到 30 天，但「超過」看的是總效期（D450）。
			const aged = await create(p.id, p.owner.actor, { type: 'agent', expiresAt: inDays(32) })
			try {
				shift = 2 * DAY_MS
				expect(await permissionsOf(short.secret, p.id)).toBe('expired')
				expect(await permissionsOf(long.secret, p.id)).toContain('api.write')
				// 平台把最長效期調成 30 天：有效期間 300 天的 token 在用到時撤銷，記進操作紀錄；20 天的照常。
				policy.tokenMaxLifetimeDays = 30
				expect(await permissionsOf(long.secret, p.id)).toBe('revoked')
				expect(await permissionsOf(fits.secret, p.id)).toContain('api.write')
				expect(await permissionsOf(aged.secret, p.id)).toBe('revoked')
				const row = await database.db.selectFrom('project_tokens').select(['revoked_at', 'revoked_by', 'revoked_reason']).where('id', '=', long.token.id).executeTakeFirstOrThrow()
				expect(row).toMatchObject({ revoked_by: 'system', revoked_reason: 'max_lifetime' })
				expect((await listAudit(database.db, { scope: 'project', projectId: p.id, targetId: long.token.id }))[0]).toMatchObject({ action: 'project.token_revoked', actor: { kind: 'system' }, details: { reason: 'max_lifetime' } })
				// 調回 365 天也不會恢復。
				policy.tokenMaxLifetimeDays = 365
				expect(await permissionsOf(long.secret, p.id)).toBe('revoked')
			}
			finally {
				shift = 0
				policy.tokenMaxLifetimeDays = 365
			}
		})

		it('revokes every over-long token at startup, across projects, without waiting for it to be used (D199)', async () => {
			const p = await project()
			const q = await project()
			const a = await create(p.id, p.owner.actor, { type: 'agent', expiresAt: inDays(200) })
			const b = await create(q.id, q.owner.actor, { type: 'personal', expiresAt: inDays(200) })
			const kept = await create(q.id, q.owner.actor, { type: 'personal', expiresAt: inDays(10) })
			try {
				policy.tokenMaxLifetimeDays = 100
				const revoked = await tokens.revokeOverLifetime()
				expect(revoked.map(token => token.id)).toEqual(expect.arrayContaining([a.token.id, b.token.id]))
				expect(revoked.map(token => token.id)).not.toContain(kept.token.id)
				expect((await tokens.list(q.id, q.owner.actor)).find(token => token.id === b.token.id)).toMatchObject({ status: 'revoked', revokedReason: 'max_lifetime' })
			}
			finally {
				policy.tokenMaxLifetimeDays = 365
			}
		})
	})

	describe('the personal-token policy (D85, D166)', () => {
		it('lets either the platform or the Workspace setting forbid elevated keys, at creation and at once on existing tokens', async () => {
			const p = await project()
			const elevated = await create(p.id, p.owner.actor, { type: 'personal', permissions: ['api.write', 'api.approve', 'changeset.merge'] })
			expect(await permissionsOf(elevated.secret, p.id)).toEqual(['api.write', 'api.approve', 'changeset.merge'])
			expect(await tokens.effectivePolicy(p.slug, p.owner.actor)).toEqual({ maxLifetimeDays: 365, personalTokenElevatedPermissions: 'allow', deniedBy: null })
			for (const [forbid, deniedBy] of [[() => { policy.personalTokenElevatedPermissions = 'deny' }, 'platform'], [() => { workspacePolicy = 'deny' }, 'workspace'], [() => { workspacePolicy = 'throw' }, 'workspace_unreadable']] as const) {
				try {
					forbid()
					// Workbench 的表單事先就知道（P0-18）：任何一邊禁止，生效的政策就是禁止，而且說明原因（讀不到設定要標出來，23 §2）。
					expect(await tokens.effectivePolicy(p.slug, p.owner.actor)).toMatchObject({ personalTokenElevatedPermissions: 'deny', deniedBy })
					expect(await permissionsOf(elevated.secret, p.id)).toEqual(['api.write'])
					await expect(create(p.id, p.owner.actor, { type: 'personal', permissions: ['project.admin'] })).rejects.toMatchObject({ code: 'token.policy_forbids' })
					// 調整時也加不進去。
					await expect(tokens.update(p.id, elevated.token.id, { permissions: ['api.write', 'api.approve', 'changeset.merge', 'project.admin'] }, p.owner.actor)).rejects.toMatchObject({ code: 'token.policy_forbids' })
				}
				finally {
					policy.personalTokenElevatedPermissions = 'allow'
					workspacePolicy = 'allow'
				}
			}
			expect(await permissionsOf(elevated.secret, p.id)).toEqual(['api.write', 'api.approve', 'changeset.merge'])
		})

		it('applies the policy per request without touching the selected keys: forbidding stops them at once, allowing again brings them back, unlike lowering the maximum lifetime (D239, D199)', async () => {
			const p = await project()
			const selected = ['api.write', 'api.approve', 'changeset.merge'] as const
			const elevated = await create(p.id, p.owner.actor, { type: 'personal', permissions: [...selected], expiresAt: inDays(300) })
			const view = async () => (await tokens.list(p.id, p.owner.actor)).find(token => token.id === elevated.token.id)
			// 驗證之後的每次請求重新計算（22 §1.2，例如 merge 用的 `recheck`）。
			const recheckedOf = async () => {
				const result = await tokens.recheck(elevated.token.id, p.id)
				return result.ok ? result.identity.permissions : result.reason
			}
			const events = await listAudit(database.db, { scope: 'project', projectId: p.id, targetId: elevated.token.id, limit: 1000 })
			const sources = [
				['platform', (value: 'allow' | 'deny') => { policy.personalTokenElevatedPermissions = value }],
				['workspace', (value: 'allow' | 'deny') => { workspacePolicy = value }],
			] as const
			for (const [source, set] of sources) {
				try {
					// 禁止：選定的權限立即失效，只剩一般的權限；token 本身和選定的權限不變。
					set('deny')
					expect(await permissionsOf(elevated.secret, p.id), source).toEqual(['api.write'])
					expect(await recheckedOf(), source).toEqual(['api.write'])
					expect(await view(), source).toMatchObject({ status: 'active', selected: [...selected], permissions: ['api.write'] })
					// 改回允許：原本選定的權限照常生效，不必重新選。
					set('allow')
					expect(await permissionsOf(elevated.secret, p.id), source).toEqual([...selected])
					expect(await recheckedOf(), source).toEqual([...selected])
					expect(await view(), source).toMatchObject({ status: 'active', selected: [...selected], permissions: [...selected] })
				}
				finally {
					policy.personalTokenElevatedPermissions = 'allow'
					workspacePolicy = 'allow'
				}
			}
			// 政策的變化沒有撤銷或改動 token，操作紀錄沒有新的一筆。
			expect(await listAudit(database.db, { scope: 'project', projectId: p.id, targetId: elevated.token.id, limit: 1000 })).toEqual(events)
			// 對照 D199：調低最長效期是撤銷，調回來也不會恢復。
			try {
				policy.tokenMaxLifetimeDays = 30
				expect(await permissionsOf(elevated.secret, p.id)).toBe('revoked')
				policy.tokenMaxLifetimeDays = 365
				expect(await permissionsOf(elevated.secret, p.id)).toBe('revoked')
				expect(await view()).toMatchObject({ status: 'revoked', revokedReason: 'max_lifetime', permissions: [] })
			}
			finally {
				policy.tokenMaxLifetimeDays = 365
			}
		})

		it('tells a member the effective policy, with the platform maximum lifetime, and nobody else (P0-18)', async () => {
			const p = await project()
			policy.tokenMaxLifetimeDays = 30
			try {
				expect(await tokens.effectivePolicy(p.id, p.owner.actor)).toEqual({ maxLifetimeDays: 30, personalTokenElevatedPermissions: 'allow', deniedBy: null })
			}
			finally {
				policy.tokenMaxLifetimeDays = 365
			}
			const outsider = await account()
			await expect(tokens.effectivePolicy(p.id, outsider.actor)).rejects.toMatchObject({ code: 'project.not_found' })
		})

		it('tells a Workspace setting that forbids elevated keys from settings it cannot read (23 §2)', async () => {
			const p = await project()
			for (const [detail, deniedBy] of [[{ policy: 'deny', readable: true }, 'workspace'], [{ policy: 'deny', readable: false }, 'workspace_unreadable'], [{ policy: 'allow', readable: true }, null]] as const) {
				const described = new TokenService({ db: database.db, projects, policy: () => policy, workspacePersonalTokenPolicy: async () => detail.policy, workspacePersonalTokenPolicyDetail: async () => detail })
				expect(await described.effectivePolicy(p.id, p.owner.actor)).toMatchObject({ personalTokenElevatedPermissions: detail.policy, deniedBy })
			}
		})
	})

	describe('management, archive and records (22 §1.2, D197, D123)', () => {
		it('lets members manage only their own tokens, without the project administrator', async () => {
			const p = await project()
			const member = await account()
			const other = await account()
			await projects.addMember(p.id, { accountId: member.id, roleIds: [] }, CLI)
			await projects.addMember(p.id, { accountId: other.id, roleIds: [] }, CLI)
			const mine = await create(p.id, member.actor, { type: 'personal' })
			expect((await tokens.list(p.id, member.actor)).map(token => token.id)).toEqual([mine.token.id])
			expect(await tokens.list(p.id, other.actor)).toEqual([])
			await expect(tokens.revoke(p.id, mine.token.id, other.actor)).rejects.toMatchObject({ code: 'token.not_found' })
			// 不是成員：和專案不存在一樣。
			const outsider = await account()
			await expect(tokens.list(p.id, outsider.actor)).rejects.toMatchObject({ code: 'project.not_found' })
			await expect(create(p.id, outsider.actor, { type: 'personal' })).rejects.toMatchObject({ code: 'project.not_found' })
			// 移除成員之前列出受影響的 token：只有專案管理能看別人的。
			await expect(tokens.listForMember(p.id, member.id, other.actor)).rejects.toMatchObject({ code: 'auth.scope_denied' })
			expect((await tokens.listForMember(p.id, member.id, p.owner.actor)).map(token => token.id)).toEqual([mine.token.id])
			// CLI 不發 token（那個 token 寫的內容會算成那個人寫的，D23），但可以列出和撤銷。
			await expect(tokens.create(p.id, { name: 'x', type: 'agent', expiresAt: inDays(1) }, CLI)).rejects.toMatchObject({ code: 'token.session_required' })
			expect((await tokens.revoke(p.id, mine.token.id, member.actor)).status).toBe('revoked')
			expect(await tokens.authenticate(mine.secret, p.id)).toEqual({ ok: false, reason: 'revoked', tokenId: mine.token.id })
			expect(await tokens.listForMember(p.id, member.id, CLI)).toEqual([])
			// 透過 token 不能建立、調整或列出自己的 token（22 §1.2）。
			const via = { kind: 'account' as const, accountId: member.id, via: { tokenId: mine.token.id, projectId: p.id, permissions: [] } }
			await expect(tokens.create(p.id, { name: 'x', type: 'agent', expiresAt: inDays(1) }, via)).rejects.toMatchObject({ code: 'token.session_required' })
			await expect(tokens.list(p.id, via)).rejects.toMatchObject({ code: 'token.session_required' })
			// 撤銷用 token 要有專案管理（D200）；自己的 token 只能用 session 撤銷。
			await expect(tokens.revoke(p.id, mine.token.id, via)).rejects.toMatchObject({ code: 'auth.scope_denied' })
		})

		it('lets a project administrator revoke, but not create or change, a member\'s token, also while archived (D200)', async () => {
			const p = await project()
			const member = await account()
			await projects.addMember(p.id, { accountId: member.id, roleIds: [p.roleId('後端')] }, CLI)
			const leaked = await create(p.id, member.actor, { type: 'agent' })
			const second = await create(p.id, member.actor, { type: 'agent' })
			await expect(tokens.update(p.id, leaked.token.id, { name: 'renamed by admin' }, p.owner.actor)).rejects.toMatchObject({ code: 'token.not_found' })
			expect(await tokens.revoke(p.id, leaked.token.id, p.owner.actor)).toMatchObject({ status: 'revoked', revokedReason: 'project_admin' })
			expect((await listAudit(database.db, { scope: 'project', projectId: p.id, targetId: leaked.token.id }))[0]).toMatchObject({ action: 'project.token_revoked', actor: { accountId: p.owner.id }, details: { reason: 'project_admin', owner: member.id } })
			await projects.archive(p.id, CLI)
			expect(await tokens.revoke(p.id, second.token.id, p.owner.actor)).toMatchObject({ status: 'revoked' })
		})

		it('lets the owner adjust the name, permissions and roles within the ceiling; the type never changes; archived: rename and shrink only (D198, D197)', async () => {
			const p = await project()
			const member = await account()
			await projects.addMember(p.id, { accountId: member.id, roleIds: [p.roleId('後端'), p.roleId('UX')] }, CLI)
			const created = await create(p.id, member.actor, { type: 'agent', roleIds: [p.roleId('後端')], permissions: ['api.write'] })
			// 範圍內加權限、改名稱。
			expect(await tokens.update(p.id, created.token.id, { name: 'Backend agent', permissions: ['api.write', 'fixture.write'] }, member.actor)).toMatchObject({ name: 'Backend agent', selected: ['api.write', 'fixture.write'], permissions: ['api.write', 'fixture.write'] })
			// 超出限定職責的上限：拒絕；把 UX 加進限定的職責之後可以。
			await expect(tokens.update(p.id, created.token.id, { permissions: ['api.write', 'ui.write'] }, member.actor)).rejects.toMatchObject({ code: 'token.permission_exceeds_cap' })
			expect(await tokens.update(p.id, created.token.id, { roleIds: [p.roleId('後端'), p.roleId('UX')], permissions: ['api.write', 'ui.write'] }, member.actor)).toMatchObject({ permissions: ['ui.write', 'api.write'] })
			await expect(tokens.update(p.id, created.token.id, { type: 'personal' }, member.actor)).rejects.toMatchObject({ code: 'token.type_immutable' })
			await expect(tokens.update(p.id, created.token.id, { roleIds: [p.roleId('QA')] }, member.actor)).rejects.toMatchObject({ code: 'token.role_not_held' })
			const audit = await listAudit(database.db, { scope: 'project', projectId: p.id, targetId: created.token.id })
			expect(audit[0]).toMatchObject({ action: 'project.token_updated', details: { fields: ['permissions', 'roles'] } })
			// 封存中：改名和縮小可以，加權限、加職責、拿掉限定都拒絕。
			await projects.archive(p.id, CLI)
			expect(await tokens.update(p.id, created.token.id, { name: 'Archived agent', permissions: ['ui.write'] }, member.actor)).toMatchObject({ name: 'Archived agent', selected: ['ui.write'] })
			expect(await tokens.update(p.id, created.token.id, { roleIds: [p.roleId('UX')] }, member.actor)).toMatchObject({ roleIds: [p.roleId('UX')] })
			await expect(tokens.update(p.id, created.token.id, { permissions: ['ui.write', 'dictionary.write'] }, member.actor)).rejects.toMatchObject({ code: 'project.archived' })
			await expect(tokens.update(p.id, created.token.id, { roleIds: null }, member.actor)).rejects.toMatchObject({ code: 'project.archived' })
			await expect(tokens.update(p.id, created.token.id, { roleIds: [p.roleId('UX'), p.roleId('後端')] }, member.actor)).rejects.toMatchObject({ code: 'project.archived' })
			// 撤銷的 token 不能再調整。
			await tokens.revoke(p.id, created.token.id, member.actor)
			await expect(tokens.update(p.id, created.token.id, { name: 'again' }, member.actor)).rejects.toMatchObject({ code: 'token.not_active' })
		})

		it('revokes a member\'s tokens when they are removed or their account is deactivated, in the same transaction and logged (22 §1.2, 29 §2)', async () => {
			const p = await project()
			const removed = await account()
			const disabled = await account()
			await projects.addMember(p.id, { accountId: removed.id, roleIds: [p.roleId('後端')] }, CLI)
			await projects.addMember(p.id, { accountId: disabled.id, roleIds: [p.roleId('後端')] }, CLI)
			const a = await create(p.id, removed.actor, { type: 'agent' })
			const b = await create(p.id, disabled.actor, { type: 'personal' })
			await projects.removeMember(p.id, removed.id, p.owner.actor)
			await accounts.deactivate(disabled.id, { kind: 'cli', label: 'ops' })
			const rows = await database.db.selectFrom('project_tokens').select(['id', 'revoked_at', 'revoked_by', 'revoked_reason']).where('id', 'in', [a.token.id, b.token.id]).execute()
			expect(rows.find(row => row.id === a.token.id)).toMatchObject({ revoked_by: p.owner.id, revoked_reason: 'member_removed' })
			expect(rows.find(row => row.id === b.token.id)).toMatchObject({ revoked_by: 'cli:ops', revoked_reason: 'account_deactivated' })
			for (const row of rows) expect(row.revoked_at).not.toBeNull()
			expect((await listAudit(database.db, { scope: 'project', projectId: p.id, targetId: b.token.id }))[0]).toMatchObject({ action: 'project.token_revoked', details: { reason: 'account_deactivated' } })
			// 重新加入、恢復帳號：撤銷的 token 不會回來。
			await accounts.restore(disabled.id, { kind: 'system' })
			await projects.addMember(p.id, { accountId: removed.id, roleIds: [p.roleId('後端')] }, CLI)
			expect(await permissionsOf(a.secret, p.id)).toBe('revoked')
			expect(await permissionsOf(b.secret, p.id)).toBe('revoked')
		})

		it('answers a non-member the same not_found for a missing slug, an existing one, bad input and an archived project (no probing)', async () => {
			const p = await project()
			const outsider = await account()
			const codeOf = (promise: Promise<unknown>) => promise.then(() => 'ok', (error: { code?: string }) => error.code ?? String(error))
			const bad = { name: '', type: 'agent', expiresAt: inDays(1) }
			const good = { name: 'x', type: 'agent', expiresAt: inDays(1) }
			const outcomes = [
				await codeOf(tokens.create(`nope-${unique()}`, bad, outsider.actor)),
				await codeOf(tokens.create(p.slug, bad, outsider.actor)),
				await codeOf(tokens.create(p.slug, good, outsider.actor)),
				await codeOf(tokens.update(p.slug, 'x', { permissions: ['nope'] }, outsider.actor)),
				await codeOf(tokens.update(`nope-${unique()}`, 'x', { name: '' }, outsider.actor)),
				await codeOf(tokens.list(p.slug, outsider.actor)),
				await codeOf(tokens.revoke(p.slug, 'x', outsider.actor)),
				await codeOf(tokens.listForMember(p.slug, p.owner.id, outsider.actor)),
			]
			await projects.archive(p.id, CLI)
			outcomes.push(await codeOf(tokens.create(p.slug, good, outsider.actor)), await codeOf(tokens.create(p.slug, bad, outsider.actor)))
			expect(outcomes).toEqual(outcomes.map(() => 'project.not_found'))
		})

		it('only displays over-lifetime tokens when listing: a CLI with another maximum never revokes the server\'s tokens (D199)', async () => {
			const p = await project()
			const created = await create(p.id, p.owner.actor, { type: 'agent', expiresAt: inDays(300) })
			// 主機上的 CLI 沒有設定最長效期（預設 365），伺服器這邊設成 365 以上；這裡用 CLI 讀到 100 天重現「設定不同」。
			const cli = new TokenService({ db: database.db, projects: new ProjectService({ db: database.db, policy: { projectCreators: 'admins' } }), policy: () => ({ tokenMaxLifetimeDays: 100, personalTokenElevatedPermissions: 'allow' }) })
			expect((await cli.list(p.slug, CLI)).find(token => token.id === created.token.id)).toMatchObject({ status: 'over_lifetime', revokedAt: null })
			expect(await cli.listForMember(p.slug, p.owner.id, CLI)).not.toContainEqual(expect.objectContaining({ id: created.token.id }))
			expect((await database.db.selectFrom('project_tokens').select('revoked_at').where('id', '=', created.token.id).executeTakeFirstOrThrow()).revoked_at).toBeNull()
			expect(await permissionsOf(created.secret, p.id)).toContain('api.write')
			// 伺服器自己的列出也只顯示。
			expect((await tokens.list(p.id, p.owner.actor)).find(token => token.id === created.token.id)).toMatchObject({ status: 'active' })
		})

		it('lets an archived project narrow an unscoped Agent token down to some of its roles (a reduction, D197)', async () => {
			const p = await project()
			const created = await create(p.id, p.owner.actor, { type: 'agent' })
			await projects.archive(p.id, CLI)
			const narrowed = await tokens.update(p.id, created.token.id, { roleIds: [p.roleId('UX')] }, p.owner.actor)
			expect(narrowed).toMatchObject({ roleIds: [p.roleId('UX')], permissions: ['semantic.write', 'sketch.write', 'ui.write', 'design-system.write', 'dictionary.write'] })
			// 拿掉限定（可能變大）仍然拒絕。
			await expect(tokens.update(p.id, created.token.id, { roleIds: null }, p.owner.actor)).rejects.toMatchObject({ code: 'project.archived' })
		})

		it('revokes with a token only for a project administrator token, and never manages one\'s own tokens through a token (D200, 22 §1.2)', async () => {
			const p = await project()
			const member = await account()
			await projects.addMember(p.id, { accountId: member.id, roleIds: [p.roleId('後端')] }, CLI)
			const victim = await create(p.id, member.actor, { type: 'agent' })
			const own = await create(p.id, member.actor, { type: 'agent' })
			const ownerVia = (permissions: readonly string[], tokenId = 't') => ({ kind: 'account' as const, accountId: p.owner.id, via: { tokenId, projectId: p.id, permissions } })
			const memberVia = { kind: 'account' as const, accountId: member.id, via: { tokenId: own.token.id, projectId: p.id, permissions: ['api.write'] } }
			// 一般成員的 token 不能撤銷，連自己的 token 也不行；也不能列出成員的 token。
			await expect(tokens.revoke(p.id, own.token.id, memberVia)).rejects.toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['project.admin'] })
			await expect(tokens.listForMember(p.id, member.id, memberVia)).rejects.toMatchObject({ code: 'auth.scope_denied' })
			await expect(tokens.revoke(p.id, victim.token.id, ownerVia(['api.write']))).rejects.toMatchObject({ code: 'auth.scope_denied' })
			// 帶專案管理的 token：可以列出、撤銷成員的 token。
			expect((await tokens.listForMember(p.id, member.id, ownerVia(['project.admin']))).map(token => token.id)).toEqual(expect.arrayContaining([victim.token.id]))
			expect(await tokens.revoke(p.id, victim.token.id, ownerVia(['project.admin']))).toMatchObject({ status: 'revoked', revokedReason: 'project_admin' })
			// 別的專案的 token：和不是成員一樣。
			await expect(tokens.revoke(p.id, own.token.id, { ...ownerVia(['project.admin']), via: { tokenId: 't', projectId: 'other', permissions: ['project.admin'] } })).rejects.toMatchObject({ code: 'auth.scope_denied' })
		})

		it('refuses token adjustments through a token, and a token of another project in the project service (22 §1.2)', async () => {
			const p = await project()
			const q = await project()
			const created = await create(p.id, p.owner.actor, { type: 'agent' })
			const via = { kind: 'account' as const, accountId: p.owner.id, via: { tokenId: created.token.id, projectId: p.id, permissions: [...PROJECT_PERMISSION_KEYS] } }
			await expect(tokens.update(p.id, created.token.id, { name: 'via token' }, via)).rejects.toMatchObject({ code: 'token.session_required' })
			// 擁有者也是 q 的專案管理，但 p 的 token 在 q 一律不算：和不是成員一樣。
			await projects.addMember(q.id, { accountId: p.owner.id, roleIds: [] }, CLI)
			await projects.setMemberRoles(q.id, p.owner.id, [(await projects.listRoles(q.id, CLI)).find(role => role.name === '專案管理')!.id], CLI)
			await expect(projects.listMembers(q.id, via)).rejects.toMatchObject({ code: 'project.not_found' })
			expect((await projects.listMembers(p.id, via)).length).toBeGreaterThan(0)
		})

		it.runIf(kind === 'postgres')('never lets a token created during the owner\'s deactivation escape the revocation (PostgreSQL)', async () => {
			const p = await project()
			const user = await account()
			await projects.addMember(p.id, { accountId: user.id, roleIds: [p.roleId('UX')] }, CLI)
			// 停用帳號的交易在撤銷 token 的查詢之後暫停（交易還沒 commit），這時候建立 token。
			let armed = true
			let release!: () => void
			let paused!: () => void
			const pausedAt = new Promise<void>((resolve) => { paused = resolve })
			const resume = new Promise<void>((resolve) => { release = resolve })
			const watched = new WeakSet<object>()
			const plugin: KyselyPlugin = {
				transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
					const node = args.node as { kind: string; from?: { froms: { table?: { identifier?: { name?: string } } }[] } }
					if (node.kind === 'SelectQueryNode' && node.from?.froms.some(from => from.table?.identifier?.name === 'project_tokens')) watched.add(args.queryId)
					return args.node
				},
				async transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
					if (armed && watched.has(args.queryId)) {
						armed = false
						paused()
						await resume
					}
					return args.result
				},
			}
			const pausing = new AccountService({ db: database.db.withPlugin(plugin), signer: SecretKeyring.fromKeys(randomBytes(32)).sessions, policy: { passwordMinLength: 12, signInRateLimit: { maxAttempts: 10, windowSeconds: 60 } } })
			const deactivation = pausing.deactivate(user.id, { kind: 'system' })
			await pausedAt
			const creation = tokens.create(p.id, { name: 'raced', type: 'agent', expiresAt: inDays(1) }, user.actor).then(created => created, (error: unknown) => error)
			// 建立要等停用 commit（鎖住帳號那一列）；給它一點時間，確認它不會先完成。
			await new Promise(resolve => setTimeout(resolve, 200))
			release()
			await deactivation
			const outcome = await creation
			await accounts.restore(user.id, { kind: 'system' })
			if (outcome && typeof outcome === 'object' && 'secret' in outcome) expect(await permissionsOf((outcome as { secret: string }).secret, p.id)).not.toEqual(expect.arrayContaining(['ui.write']))
			else expect(outcome).toMatchObject({ code: 'project.not_found' })
		})

		it('creates no token once the archive commits, even when the archive starts while the creation is in flight (D197)', async () => {
			const p = await project()
			let armed = true
			let archiving: Promise<unknown> | undefined
			const racing = new TokenService({
				db: database.db,
				projects,
				policy: () => policy,
				now: clock,
				beforeWrite: async () => {
					if (!armed) return
					armed = false
					archiving = projects.archive(p.id, CLI)
					// 讓封存有機會先 commit：鎖住專案那一列的時候，它會等這次建立結束。
					await Promise.race([archiving, new Promise(resolve => setTimeout(resolve, 300))])
				},
			})
			const outcome = await racing.create(p.id, { name: 'race', type: 'agent', expiresAt: inDays(5) }, p.owner.actor).then(created => created, (error: unknown) => error)
			await archiving
			const archivedRow = await database.db.selectFrom('projects').select('archived_at').where('id', '=', p.id).executeTakeFirstOrThrow()
			expect(archivedRow.archived_at).not.toBeNull()
			if ('token' in (outcome as object)) {
				// 建立一定在封存之前 commit：兩筆紀錄的 ID（UUIDv7，依配發順序遞增）照寫入的先後排列。
				const events = await listAudit(database.db, { scope: 'project', projectId: p.id, limit: 1000 })
				const created = events.find(event => event.action === 'project.token_created')!
				const archived = events.find(event => event.action === 'project.state_changed' && JSON.stringify(event.details).includes('archived'))!
				expect(created.id < archived.id).toBe(true)
			}
			else {
				expect(outcome).toMatchObject({ code: 'project.archived' })
			}
		})

		it('refuses issuing tokens in an archived project but lets owners and the CLI revoke them (D197)', async () => {
			const p = await project()
			const kept = await create(p.id, p.owner.actor, { type: 'agent' })
			const other = await create(p.id, p.owner.actor, { type: 'personal' })
			await projects.archive(p.id, CLI)
			await expect(create(p.id, p.owner.actor, { type: 'agent' })).rejects.toMatchObject({ code: 'project.archived' })
			// token 仍然能讀（29 §7）：驗證成功，權限照樣計算；寫入由專案狀態另外擋。
			expect((await tokens.authenticate(kept.secret, p.id)).ok).toBe(true)
			expect((await tokens.revoke(p.id, kept.token.id, p.owner.actor)).status).toBe('revoked')
			expect((await tokens.revoke(p.id, other.token.id, CLI)).status).toBe('revoked')
		})

		it('refuses to revoke a token that is already revoked or expired, and records nothing (D545 (7))', async () => {
			const p = await project()
			const member = await account()
			await projects.addMember(p.id, { accountId: member.id, roleIds: [] }, CLI)
			const revoked = await create(p.id, member.actor, { type: 'agent' })
			const expired = await create(p.id, member.actor, { type: 'agent' })
			const revocations = async (tokenId: string) => (await listAudit(database.db, { scope: 'project', projectId: p.id, targetId: tokenId })).filter(event => event.action === 'project.token_revoked').length
			const stored = (tokenId: string) => database.db.selectFrom('project_tokens').select(['revoked_at', 'revoked_by', 'revoked_reason']).where('id', '=', tokenId).executeTakeFirstOrThrow()
			await tokens.revoke(p.id, revoked.token.id, member.actor)
			const before = await stored(revoked.token.id)
			await database.db.updateTable('project_tokens').set({ created_at: Date.now() - 2 * DAY_MS, expires_at: Date.now() - 1 }).where('id', '=', expired.token.id).execute()
			for (const actor of [member.actor, p.owner.actor, CLI]) {
				await expect(tokens.revoke(p.id, revoked.token.id, actor)).rejects.toMatchObject({ code: 'token.not_active' })
				await expect(tokens.revoke(p.id, expired.token.id, actor)).rejects.toMatchObject({ code: 'token.not_active' })
			}
			expect(await stored(revoked.token.id)).toEqual(before)
			expect(await revocations(revoked.token.id)).toBe(1)
			// 到期就是終點：沒有變成撤銷，也沒有紀錄。
			expect(await stored(expired.token.id)).toEqual({ revoked_at: null, revoked_by: null, revoked_reason: null })
			expect(await revocations(expired.token.id)).toBe(0)
			expect((await tokens.list(p.id, member.actor)).find(token => token.id === expired.token.id)).toMatchObject({ status: 'expired' })
			// 別人的 token 照舊是找不到，不透露它已經結束。
			const other = await account()
			await projects.addMember(p.id, { accountId: other.id, roleIds: [] }, CLI)
			await expect(tokens.revoke(p.id, revoked.token.id, other.actor)).rejects.toMatchObject({ code: 'token.not_found' })
		})

		it('leaves tokens that already ended alone when their owner is removed or deactivated (D545 (7))', async () => {
			const p = await project()
			for (const reason of ['member_removed', 'account_deactivated'] as const) {
				const member = await account()
				await projects.addMember(p.id, { accountId: member.id, roleIds: [] }, CLI)
				const [revoked, expired, active] = [await create(p.id, member.actor, { type: 'agent' }), await create(p.id, member.actor, { type: 'agent' }), await create(p.id, member.actor, { type: 'agent' })]
				await tokens.revoke(p.id, revoked.token.id, member.actor)
				await database.db.updateTable('project_tokens').set({ created_at: Date.now() - 2 * DAY_MS, expires_at: Date.now() - 1 }).where('id', '=', expired.token.id).execute()
				if (reason === 'member_removed') await projects.removeMember(p.id, member.id, CLI)
				else await accounts.deactivate(member.id, { kind: 'cli', label: 'ops' })
				const reasons = async (tokenId: string) => (await listAudit(database.db, { scope: 'project', projectId: p.id, targetId: tokenId })).filter(event => event.action === 'project.token_revoked').map(event => event.details?.reason)
				expect([await reasons(revoked.token.id), await reasons(expired.token.id), await reasons(active.token.id)]).toEqual([['owner'], [], [reason]])
				expect(await database.db.selectFrom('project_tokens').select(['revoked_at']).where('id', '=', expired.token.id).executeTakeFirstOrThrow()).toEqual({ revoked_at: null })
			}
		})

		it('still revokes a token that is only unusable for now: over the maximum lifetime, or its owner left and came back (D545 (7), D199)', async () => {
			const p = await project()
			const member = await account()
			await projects.addMember(p.id, { accountId: member.id, roleIds: [] }, CLI)
			// 平台之後調低最長效期、還沒撤銷：把上限調回去就又能用，所以還撤銷得了。
			const long = await create(p.id, member.actor, { type: 'agent', expiresAt: inDays(300) })
			const lowered = new TokenService({ db: database.db, projects, policy: () => ({ tokenMaxLifetimeDays: 100, personalTokenElevatedPermissions: 'allow' }) })
			expect((await lowered.list(p.id, member.actor))[0]).toMatchObject({ status: 'over_lifetime' })
			expect(await lowered.revoke(p.id, long.token.id, member.actor)).toMatchObject({ status: 'revoked', revokedReason: 'owner' })
			const inactive = await create(p.id, member.actor, { type: 'agent' })
			await database.db.updateTable('project_tokens').set({ created_at: 1, expires_at: inDays(1) }).where('id', '=', inactive.token.id).execute()
			const roomy = new TokenService({ db: database.db, projects, policy: () => ({ tokenMaxLifetimeDays: 100_000, personalTokenElevatedPermissions: 'allow' }) })
			expect((await roomy.list(p.id, member.actor)).find(token => token.id === inactive.token.id)).toMatchObject({ status: 'inactive' })
			expect(await roomy.revoke(p.id, inactive.token.id, member.actor)).toMatchObject({ status: 'revoked', revokedReason: 'owner' })
		})

		it('lets exactly one of two concurrent revocations succeed, with one record (D545 (7))', async () => {
			const p = await project()
			const created = await create(p.id, p.owner.actor, { type: 'agent' })
			const outcomes = await Promise.allSettled([tokens.revoke(p.id, created.token.id, p.owner.actor), tokens.revoke(p.id, created.token.id, CLI), tokens.revoke(p.id, created.token.id, p.owner.actor)])
			expect(outcomes.filter(item => item.status === 'fulfilled')).toHaveLength(1)
			for (const outcome of outcomes) if (outcome.status === 'rejected') expect(outcome.reason).toMatchObject({ code: 'token.not_active' })
			expect((await listAudit(database.db, { scope: 'project', projectId: p.id, targetId: created.token.id })).map(event => event.action)).toEqual(['project.token_revoked', 'project.token_created'])
		})

		it('works only on its own project, stores only a hash, and records creation and revocation without the secret', async () => {
			const p = await project()
			const q = await project()
			const created = await create(p.id, p.owner.actor, { type: 'agent', name: 'CI' })
			expect(created.secret).toMatch(PROJECT_TOKEN_PATTERN)
			expect(created.token.display).toMatch(/^specdesk_tk_[a-z2-7]{10}_\*{8}$/u)
			expect(created.secret.startsWith(created.token.display.slice(0, -8))).toBe(true)
			expect(await tokens.authenticate(created.secret, q.id)).toMatchObject({ ok: false, reason: 'other_project' })
			// 秘密錯一個字元、形狀不對：猜測。
			const wrong = created.secret.slice(0, -1) + (created.secret.endsWith('a') ? 'b' : 'a')
			expect(await tokens.authenticate(wrong, p.id)).toEqual({ ok: false, reason: 'unknown' })
			expect(await tokens.authenticate('specdesk_t_abcd_abcdefghij_x', p.id)).toEqual({ ok: false, reason: 'malformed' })
			await tokens.revoke(p.id, created.token.id, p.owner.actor)
			const row = await database.db.selectFrom('project_tokens').selectAll().where('id', '=', created.token.id).executeTakeFirstOrThrow()
			expect(row.secret_hash).toMatch(/^sha256:[0-9a-f]{64}$/u)
			const everything = JSON.stringify([row, await tokens.list(p.id, p.owner.actor), await listAudit(database.db, { scope: 'project', projectId: p.id, limit: 1000 })])
			expect(everything).not.toContain(created.secret)
			expect(everything).not.toContain(created.secret.slice(-52))
			const events = await listAudit(database.db, { scope: 'project', projectId: p.id, targetId: created.token.id })
			expect(events.map(event => event.action)).toEqual(['project.token_revoked', 'project.token_created'])
			expect(events[1]).toMatchObject({ actor: { kind: 'account', accountId: p.owner.id }, details: { type: 'agent', owner: p.owner.id } })
			expect(JSON.stringify(events)).not.toContain(row.secret_hash)
		})

		it('gives P0-17 the authoring guidance of the chosen roles, and P0-12 the token, its type, owner and roles', async () => {
			const p = await project()
			await projects.updateRole(p.id, p.roleId('UX'), { guidance: 'Only write UI and dictionary entries.' }, CLI)
			const created = await create(p.id, p.owner.actor, { type: 'agent', roleIds: [p.roleId('UX')] })
			const result = await tokens.authenticate(created.secret, p.id)
			if (!result.ok) throw new Error(result.reason)
			expect(result.identity).toMatchObject({ tokenId: created.token.id, type: 'agent', account: { id: p.owner.id }, roleIds: [p.roleId('UX')], projectId: p.id })
			expect(await tokens.authoringGuidance(result.identity)).toEqual([{ roleId: p.roleId('UX'), name: 'UX', guidance: 'Only write UI and dictionary entries.' }])
		})

		it('deletes a project\'s tokens with the project (29 §7)', async () => {
			const p = await project()
			await create(p.id, p.owner.actor, { type: 'agent', roleIds: [p.roleId('UX')], permissions: ['ui.write'] })
			await database.db.transaction().execute(trx => deleteProjectTokens(trx, p.id))
			expect(await database.db.selectFrom('project_tokens').select('id').where('project_id', '=', p.id).execute()).toEqual([])
		})
	})
})
