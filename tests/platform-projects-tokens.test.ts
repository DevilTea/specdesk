import { randomBytes } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { listAudit } from '../src/platform/accounts/audit'
import { PROJECT_TOKEN_PATTERN } from '../src/platform/accounts/secrets'
import { AccountService } from '../src/platform/accounts/service'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest } from '../src/platform/database/migrator'
import { AGENT_TOKEN_UNGRANTABLE_KEYS, PROJECT_PERMISSION_KEYS } from '../src/platform/projects/permissions'
import { ProjectService, type ProjectActor } from '../src/platform/projects/service'
import { DAY_MS, deleteProjectTokens, TokenService, tokenPermissions, type TokenPolicy } from '../src/platform/projects/tokens'
import { SecretKeyring } from '../src/platform/secret-key'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'

// 驗收依據（P0-07）：22 §1.2（token 只屬於一個專案和一個帳號；兩種類型建立時決定；Agent token 強制扣掉不能授予
// Agent token 的權限；個人 token 可以帶，政策可以禁止、關掉之後既有 token 立即失效；權限上限是本人目前的職責，建立時
// 可以縮小，每次請求重新計算；被移出專案或帳號停用時失效；限定職責 D179；到期日 D186），29 §2（停用後恢復，token 不會
// 回來）、§4（最長效期，D192 預設 365 天）、§8 與 D197（封存時不能發 token、可以撤銷），D85、D123、D166。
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
			// 同一個人的個人 token 帶得到（政策允許時）。
			const personal = await create(p.id, p.owner.actor, { type: 'personal' })
			expect(await permissionsOf(personal.secret, p.id)).toEqual(PROJECT_PERMISSION_KEYS)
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
			// 建立之後把核准、merge、專案管理加進 UX 職責：Agent token 照樣拿不到。
			await projects.updateRole(p.id, p.roleId('UX'), { permissions: [...PROJECT_PERMISSION_KEYS] }, CLI)
			const after = await permissionsOf(ux.secret, p.id)
			expect(ungrantable(after)).toEqual([])
			expect(after).toContain('api.write')
		})

		it('computes the cap with tokenPermissions for any input', () => {
			const all = [...PROJECT_PERMISSION_KEYS]
			expect(ungrantable(tokenPermissions({ type: 'agent', memberPermissions: all, elevatedAllowed: true }))).toEqual([])
			expect(ungrantable(tokenPermissions({ type: 'agent', memberPermissions: all, scopedRolePermissions: all, scope: all, elevatedAllowed: true }))).toEqual([])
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
			// 擁有者失去 QA：上限只剩後端。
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

		it('narrows a token at creation to part of its cap, never beyond it, and keeps it narrowed', async () => {
			const p = await project()
			const member = await account()
			await projects.addMember(p.id, { accountId: member.id, roleIds: [p.roleId('後端')] }, CLI)
			await expect(create(p.id, member.actor, { type: 'agent', permissions: ['api.write', 'ui.write'] })).rejects.toMatchObject({ code: 'token.permission_exceeds_cap' })
			await expect(create(p.id, member.actor, { type: 'agent', permissions: ['nope.write'] })).rejects.toMatchObject({ code: 'token.unknown_permission' })
			const narrowed = await create(p.id, member.actor, { type: 'agent', permissions: ['api.write'] })
			expect(narrowed.token.scope).toEqual(['api.write'])
			expect(await permissionsOf(narrowed.secret, p.id)).toEqual(['api.write'])
			// 擁有者多拿到 UX：縮小過的 token 不會跟著變多；沒有縮小的會。
			const full = await create(p.id, member.actor, { type: 'agent' })
			await projects.setMemberRoles(p.id, member.id, [p.roleId('後端'), p.roleId('UX')], CLI)
			expect(await permissionsOf(narrowed.secret, p.id)).toEqual(['api.write'])
			expect(await permissionsOf(full.secret, p.id)).toContain('ui.write')
			// 擁有者失去後端：縮小的範圍也跟著上限消失。
			await projects.setMemberRoles(p.id, member.id, [p.roleId('UX')], CLI)
			expect(await permissionsOf(narrowed.secret, p.id)).toEqual([])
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
			expect(await permissionsOf(created.secret, p.id)).toBe('inactive')
			await new Promise(resolve => setTimeout(resolve, 2))
			await projects.addMember(p.id, { accountId: member.id, roleIds: [p.roleId('後端')] }, CLI)
			expect(await permissionsOf(created.secret, p.id)).toBe('inactive')
			expect((await tokens.list(p.id, member.actor))[0]).toMatchObject({ id: created.token.id, status: 'inactive', permissions: [] })
			const fresh = await create(p.id, member.actor, { type: 'agent' })
			expect(await permissionsOf(fresh.secret, p.id)).toContain('api.write')
		})

		it('ends a token when its owner is deactivated, and a restore brings none back (29 §2)', async () => {
			const p = await project()
			const member = await account()
			await projects.addMember(p.id, { accountId: member.id, roleIds: [p.roleId('後端')] }, CLI)
			const created = await create(p.id, member.actor, { type: 'personal' })
			await accounts.deactivate(member.id, { kind: 'system' })
			expect(await permissionsOf(created.secret, p.id)).toBe('inactive')
			await accounts.restore(member.id, { kind: 'system' })
			expect(await permissionsOf(created.secret, p.id)).toBe('inactive')
			await new Promise(resolve => setTimeout(resolve, 2))
			const fresh = await create(p.id, member.actor, { type: 'personal' })
			expect(await permissionsOf(fresh.secret, p.id)).toEqual(['semantic.write', 'api.write', 'api.approve', 'api.finalize', 'fixture.write', 'fixture.approve', 'fixture.finalize'])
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

		it('refuses an expired token, and lowering the maximum ends the over-long ones at once', async () => {
			const p = await project()
			const short = await create(p.id, p.owner.actor, { type: 'agent', expiresAt: inDays(2) })
			const long = await create(p.id, p.owner.actor, { type: 'agent', expiresAt: inDays(300) })
			try {
				shift = 2 * DAY_MS
				expect(await permissionsOf(short.secret, p.id)).toBe('expired')
				expect(await permissionsOf(long.secret, p.id)).not.toBe('expired')
				// 平台把最長效期調成 1 天：建立滿 1 天的 token 立即失效。
				policy.tokenMaxLifetimeDays = 1
				expect(await permissionsOf(long.secret, p.id)).toBe('expired')
				policy.tokenMaxLifetimeDays = 365
				expect(await permissionsOf(long.secret, p.id)).not.toBe('expired')
			}
			finally {
				shift = 0
				policy.tokenMaxLifetimeDays = 365
			}
		})
	})

	describe('the personal-token policy (D85, D166)', () => {
		it('lets either the platform or the Workspace setting forbid elevated keys, at creation and at once on existing tokens', async () => {
			const p = await project()
			const elevated = await create(p.id, p.owner.actor, { type: 'personal', permissions: ['api.write', 'api.approve', 'changeset.merge'] })
			expect(await permissionsOf(elevated.secret, p.id)).toEqual(['api.write', 'api.approve', 'changeset.merge'])
			for (const forbid of [() => { policy.personalTokenElevatedPermissions = 'deny' }, () => { workspacePolicy = 'deny' }, () => { workspacePolicy = 'throw' }]) {
				try {
					forbid()
					expect(await permissionsOf(elevated.secret, p.id)).toEqual(['api.write'])
					await expect(create(p.id, p.owner.actor, { type: 'personal', permissions: ['project.admin'] })).rejects.toMatchObject({ code: 'token.policy_forbids' })
					// 沒有縮小的個人 token 也扣掉那些權限。
					const plain = await create(p.id, p.owner.actor, { type: 'personal' })
					expect(ungrantable(await permissionsOf(plain.secret, p.id))).toEqual([])
				}
				finally {
					policy.personalTokenElevatedPermissions = 'allow'
					workspacePolicy = 'allow'
				}
			}
			expect(await permissionsOf(elevated.secret, p.id)).toEqual(['api.write', 'api.approve', 'changeset.merge'])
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
