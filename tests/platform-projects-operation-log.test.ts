import { randomBytes } from 'node:crypto'

import type { KyselyPlugin, PluginTransformQueryArgs, PluginTransformResultArgs } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { auditErrorSummary, AuditQueryError, queryAudit, recordAudit, sanitizeAuditDetails, type AuditEvent, type AuditScope } from '../src/platform/accounts/audit'
import { AccountService } from '../src/platform/accounts/service'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest } from '../src/platform/database/migrator'
import { parseRemoteUrl } from '../src/platform/git/remote-url'
import { ProjectService, type ProjectActor } from '../src/platform/projects/service'
import { DAY_MS, deleteProjectTokens, TokenService, type TokenPolicy } from '../src/platform/projects/tokens'
import { ProjectRepositoryStore, RepositoryError } from '../src/platform/repositories/store'
import { SecretKeyring } from '../src/platform/secret-key'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'

// 驗收依據（P0-16）：「不產生 commit 的事件都查得到」。事件的來源：
// - 22 §4：操作紀錄放在服務端，成員和職責的變更等不產生 commit 的事件記在平台資料庫（D72、D120、D128）；
// - 22 §1.1（職責的修改記進 audit log）、§1.2（token 的名稱是它在操作紀錄裡的顯示名稱；D199 最長效期的撤銷、D200 專案
//   管理者的撤銷記進操作紀錄）；D129（身分分成 Agent token 和個人 token）；
// - 29 §2（平台管理員把自己或別人加成專案管理記進 audit log；平台管理員不會自動看到專案內容；停用讓成員關係失效）、
//   §3（重新產生設定連結記進平台 audit log，D187；登入成功或失敗不記，D195）、§7（封存、解除封存、刪除記在平台層級；
//   刪除時專案的操作紀錄跟著刪掉）、§8（每個狀態的轉換都記進操作紀錄）；
// - 23 §2、D205（連線失敗只帶分類，不帶 git 的原始輸出）。
// SQLite 和 PostgreSQL 跑同一份。

const CLI: ProjectActor = { kind: 'cli', label: 'tester' }

describe.each(TEST_DATABASE_KINDS)('the operation log and the platform audit log on %s', (kind) => {
	let target: TestDatabaseTarget
	let database: PlatformDatabase
	let accounts: AccountService
	let projects: ProjectService
	let tokens: TokenService
	const policy: TokenPolicy = { tokenMaxLifetimeDays: 365, personalTokenElevatedPermissions: 'allow' }

	beforeAll(async () => {
		target = await createTestDatabase(kind)
		database = await target.open()
		await migrateToLatest(database, PLATFORM_MIGRATIONS)
		accounts = new AccountService({ db: database.db, signer: SecretKeyring.fromKeys(randomBytes(32)).sessions, policy: { passwordMinLength: 12, signInRateLimit: { maxAttempts: 10, windowSeconds: 60 } } })
		projects = new ProjectService({ db: database.db, policy: { projectCreators: 'admins' } })
		tokens = new TokenService({ db: database.db, projects, policy: () => policy, workspacePersonalTokenPolicy: async () => 'allow' })
	})

	afterAll(async () => {
		await target.dispose()
	})

	const unique = () => randomBytes(4).toString('hex')

	async function account(options: Readonly<{ admin?: boolean; actor?: ProjectActor }> = {}) {
		const created = await accounts.createAccount({ username: `u-${unique()}`, admin: options.admin === true }, options.actor ?? { kind: 'system' })
		return { id: created.account.id, username: created.account.username, displayName: created.account.displayName, setupToken: created.setupLink.token, actor: { kind: 'account', accountId: created.account.id } as ProjectActor }
	}

	async function all(scope: AuditScope, projectId?: string): Promise<readonly AuditEvent[]> {
		return (await queryAudit(database.db, { scope, ...(projectId !== undefined ? { projectId } : {}), limit: 1000, includeTokenNames: scope === 'project' })).events
	}

	const actionsOf = (events: readonly AuditEvent[]) => new Set(events.map(event => event.action))

	/** 平台把 token 最長效期調成 1 天，撤銷這個專案超過的 token（D199）。 */
	const lowerMaxLifetime = (projectId: string) => new TokenService({ db: database.db, projects, policy: () => ({ ...policy, tokenMaxLifetimeDays: 1 }), workspacePersonalTokenPolicy: async () => 'allow' }).revokeOverLifetime(projectId)

	it('records every non-commit event of the features that exist, each at its level, and drops the project log with the project (22 §4, 29 §2, §3, §7, §8)', async () => {
		const admin = await account({ admin: true })
		const owner = await account({ actor: admin.actor })
		const member = await account({ actor: admin.actor })
		const rescuer = await account({ admin: true })
		// 帳號（29 §2、§3、D187）。
		await accounts.regenerateSetupLink(member.id, admin.actor)
		await accounts.setAdmin(member.id, true, admin.actor)
		await accounts.setAdmin(member.id, false, admin.actor)
		await accounts.updateProfile(member.id, { displayName: 'Member' }, admin.actor)
		// 專案、成員、職責（29 §6、22 §1.1）。
		const { project, roles } = await projects.createProject({ name: 'Inventory', slug: `inv-${unique()}`, assignments: [{ accountId: owner.id, templates: ['project-admin'] }] }, admin.actor)
		const adminRole = roles.find(role => role.template === 'project-admin')!
		await projects.addMember(project.slug, { accountId: member.id }, owner.actor)
		const role = await projects.createRole(project.slug, { name: 'Reviewer', permissions: ['ui.approve'] }, owner.actor)
		await projects.updateRole(project.slug, role.id, { guidance: 'Look at the UI.' }, owner.actor)
		await projects.setMemberRoles(project.slug, member.id, [role.id], owner.actor)
		await projects.assignProjectAdmin(project.slug, { accountId: rescuer.id }, rescuer.actor)
		// 停用和恢復讓成員關係失效、回來（29 §2）。
		await accounts.deactivate(member.id, admin.actor)
		await accounts.restore(member.id, admin.actor)
		// token（22 §1.2、D198、D199、D200）。
		const token = await tokens.create(project.slug, { name: 'Laptop', type: 'agent', expiresAt: Date.now() + 30 * DAY_MS }, owner.actor)
		await tokens.update(project.slug, token.token.id, { name: 'Laptop agent' }, owner.actor)
		await tokens.revoke(project.slug, token.token.id, owner.actor)
		await projects.setMemberRoles(project.slug, member.id, [role.id, adminRole.id], owner.actor)
		const leaked = await tokens.create(project.slug, { name: 'CI', type: 'personal', expiresAt: Date.now() + 30 * DAY_MS }, member.actor)
		await tokens.revoke(project.slug, leaked.token.id, owner.actor)
		const long = await tokens.create(project.slug, { name: 'Long', type: 'personal', expiresAt: Date.now() + 300 * DAY_MS }, owner.actor)
		const lowered = new TokenService({ db: database.db, projects, policy: () => ({ ...policy, tokenMaxLifetimeDays: 30 }), workspacePersonalTokenPolicy: async () => 'allow' })
		expect((await lowered.revokeOverLifetime(project.id)).map(item => item.id)).toEqual([long.token.id])
		// 狀態（29 §8）：G0 完成、認證失效（帶失敗的分類，D202）、恢復、封存、解除封存。
		await projects.completeSetup(project.slug, { workspaceFound: false }, CLI)
		await projects.markInitialized(project.slug, CLI)
		await projects.setCredentialsFailed(project.slug, true, { kind: 'system' }, 'host_key')
		await projects.setCredentialsFailed(project.slug, false, owner.actor)
		await projects.archive(project.slug, owner.actor)
		await projects.unarchive(project.slug, owner.actor)
		await projects.removeMember(project.slug, member.id, owner.actor)
		await projects.deleteRole(project.slug, role.id, owner.actor)

		const projectLog = await all('project', project.id)
		const expectedProject = [
			'project.created',
			'project.member_added',
			'project.member_roles_changed',
			'project.member_removed',
			'project.member_deactivated',
			'project.member_reactivated',
			'project.role_created',
			'project.role_updated',
			'project.role_deleted',
			'project.token_created',
			'project.token_updated',
			'project.token_revoked',
			'project.state_changed',
		]
		expect([...actionsOf(projectLog)].sort()).toEqual([...expectedProject].sort())
		// 每一種撤銷的原因都分得出來（22 §1.2、D199、D200）。
		expect(projectLog.filter(event => event.action === 'project.token_revoked').map(event => [event.target?.id, event.details?.reason]))
			.toEqual(expect.arrayContaining([[token.token.id, 'owner'], [leaked.token.id, 'project_admin'], [long.token.id, 'max_lifetime']]))
		// 每一個狀態轉換都在（29 §8），認證失效帶失敗的分類。
		expect(projectLog.filter(event => event.action === 'project.state_changed').map(event => event.details).reverse()).toEqual([
			{ from: ['setup'], to: ['uninitialized'] },
			{ from: ['uninitialized'], to: ['ready'] },
			{ failure: 'host_key', from: ['ready'], to: ['credentials_failed'] },
			{ from: ['credentials_failed'], to: ['ready'] },
			{ from: ['ready'], to: ['archived'] },
			{ from: ['archived'], to: ['ready'] },
		])
		// 平台管理員指派專案管理：專案這一層看得到成員的變更（22 §4）。
		expect(projectLog.find(event => event.target?.id === rescuer.id)).toMatchObject({ action: 'project.member_added', actor: { accountId: rescuer.id }, details: { adminAssignment: true, roleIds: [adminRole.id] } })

		const platformLog = (await all('platform')).filter(event => event.projectId === project.id || [owner.id, member.id, rescuer.id].includes(event.target?.id ?? ''))
		expect([...actionsOf(platformLog)].sort()).toEqual([
			'account.admin_granted',
			'account.admin_revoked',
			'account.created',
			'account.deactivated',
			'account.restored',
			'account.setup_link_regenerated',
			'account.updated',
			'project.admin_assigned',
			'project.archived',
			'project.created',
			'project.unarchived',
		])
		// 平台這一層不列任何專案層級的紀錄（平台管理員不會自動看到專案內容，29 §2）。
		expect(platformLog.every(event => event.scope === 'platform')).toBe(true)

		// 刪除（29 §7）：專案的操作紀錄跟著刪掉，平台這一層記下開始和完成。
		await projects.archive(project.slug, rescuer.actor)
		await projects.beginDelete(project.slug, { confirmName: 'Inventory' }, rescuer.actor)
		await projects.finishDelete(project.id, rescuer.actor, {}, [deleteProjectTokens])
		expect(await all('project', project.id)).toEqual([])
		expect((await queryAudit(database.db, { projectId: project.id, actions: ['project.delete_started', 'project.deleted'] })).events.map(event => event.action)).toEqual(['project.deleted', 'project.delete_started'])
	})

	it('leaves nothing in the log of a project being deleted when the periodic fetch records an event late (29 §7)', async () => {
		const admin = await account({ admin: true })
		const { project } = await projects.createProject({ name: 'Late', slug: `late-${unique()}` }, admin.actor)
		const repositories = new ProjectRepositoryStore({ db: database.db })
		await repositories.saveRepository(project.id, { remote: parseRemoteUrl('https://example.test/team/late.git') }, CLI)
		await projects.completeSetup(project.slug, { workspaceFound: true }, CLI)
		await database.db.updateTable('project_repositories').set({ default_branch: 'main' }).where('project_id', '=', project.id).execute()
		// 專案還在：記下來。
		expect(await repositories.updateDetectedDefaultBranch(project.id, 'trunk')).toBe(true)
		await repositories.recordRecloned(project.id)
		expect([...actionsOf(await all('project', project.id))]).toEqual(expect.arrayContaining(['project.default_branch_changed', 'project.recloned']))
		// 刪除開始之後才到的 fetch 結果：不記、也不改（刪除會刪掉專案的紀錄，晚到的那一筆會變成對不到專案的紀錄）。
		await projects.archive(project.slug, admin.actor)
		await projects.beginDelete(project.slug, { confirmName: 'Late' }, admin.actor)
		const before = (await all('project', project.id)).length
		expect(await repositories.updateDetectedDefaultBranch(project.id, 'develop')).toBe(false)
		await repositories.recordRecloned(project.id)
		expect((await all('project', project.id)).length).toBe(before)
	})

	it('records nothing for a project being deleted when its member is deactivated, and keeps no record whose project is gone (29 §7)', async () => {
		const admin = await account({ admin: true })
		const member = await account()
		const { project } = await projects.createProject({ name: 'Leaving', slug: `leaving-${unique()}`, assignments: [{ accountId: member.id, templates: ['project-admin'] }] }, admin.actor)
		await tokens.create(project.slug, { name: 'Agent', type: 'agent', expiresAt: Date.now() + 30 * DAY_MS }, member.actor)
		await projects.archive(project.slug, admin.actor)
		await projects.beginDelete(project.slug, { confirmName: 'Leaving' }, admin.actor)
		const before = (await all('project', project.id)).length
		await accounts.deactivate(member.id, admin.actor)
		await lowerMaxLifetime(project.id)
		expect((await all('project', project.id)).length).toBe(before)
		await projects.finishDelete(project.id, admin.actor, {}, [deleteProjectTokens])
		expect(await database.db.selectFrom('audit_log').select('id').where('scope', '=', 'project').where('project_id', '=', project.id).execute()).toEqual([])
	})

	it('reads the default branch first and writes nothing when the fetch saw no change', async () => {
		const statements: string[] = []
		const counter: KyselyPlugin = {
			transformQuery: (args: PluginTransformQueryArgs) => { statements.push(args.node.kind); return args.node },
			transformResult: async (args: PluginTransformResultArgs) => args.result,
		}
		const admin = await account({ admin: true })
		const { project } = await projects.createProject({ name: 'Quiet', slug: `quiet-${unique()}` }, admin.actor)
		const repositories = new ProjectRepositoryStore({ db: database.db })
		await repositories.saveRepository(project.id, { remote: parseRemoteUrl('https://example.test/team/quiet.git') }, CLI)
		await database.db.updateTable('project_repositories').set({ default_branch: 'main' }).where('project_id', '=', project.id).execute()
		const counted = new ProjectRepositoryStore({ db: database.db.withPlugin(counter) })
		expect(await counted.updateDetectedDefaultBranch(project.id, 'main')).toBe(false)
		expect(statements).toEqual(['SelectQueryNode'])
	})

	it('does not record sign-ins (D195)', async () => {
		const user = await account()
		await accounts.setPasswordWithLink(user.setupToken, 'correct horse battery staple', { clientAddress: '127.0.0.1' })
		const before = (await queryAudit(database.db, { targetId: user.id, limit: 1000 })).events.length
		await accounts.signIn({ identifier: user.username, password: 'correct horse battery staple' }, { clientAddress: '127.0.0.1', origin: 'http://127.0.0.1:3000' })
		await accounts.signIn({ identifier: user.username, password: 'wrong password here' }, { clientAddress: '127.0.0.1', origin: 'http://127.0.0.1:3000' }).catch(() => undefined)
		expect((await queryAudit(database.db, { targetId: user.id, limit: 1000 })).events.length).toBe(before)
		expect((await queryAudit(database.db, { actorAccountId: user.id, limit: 1000 })).events).toEqual([])
	})

	it('attributes a token\'s action to its owner and the token, with the type kept after the project is gone (D129, 22 §1.2)', async () => {
		const admin = await account({ admin: true })
		const owner = await account()
		const { project } = await projects.createProject({ name: 'Via', slug: `via-${unique()}`, assignments: [{ accountId: owner.id, templates: ['project-admin'] }] }, admin.actor)
		const personal = await tokens.create(project.slug, { name: 'Release script', type: 'personal', expiresAt: Date.now() + 30 * DAY_MS, permissions: ['project.admin'] }, owner.actor)
		const viaToken: ProjectActor = { kind: 'account', accountId: owner.id, via: { tokenId: personal.token.id, projectId: project.id, permissions: ['project.admin'] } }
		const role = await projects.createRole(project.slug, { name: 'Scripted', permissions: [] }, viaToken)
		await projects.archive(project.slug, viaToken)

		const [created] = (await queryAudit(database.db, { scope: 'project', projectId: project.id, targetId: role.id, includeTokenNames: true })).events
		expect(created!.actor).toEqual({ kind: 'account', accountId: owner.id, label: `token:${personal.token.id}`, username: owner.username, displayName: owner.displayName, token: { id: personal.token.id, type: 'personal', name: 'Release script', recordedName: 'Release script' } })
		// 名稱是目前的名稱（D198 可以改名）。
		await tokens.update(project.slug, personal.token.id, { name: 'Release bot' }, owner.actor)
		expect((await queryAudit(database.db, { scope: 'project', projectId: project.id, targetId: role.id, includeTokenNames: true })).events[0]!.actor.token).toEqual({ id: personal.token.id, type: 'personal', name: 'Release bot', recordedName: 'Release script' })
		// 建立和調整記下當時的名稱，改名另外記舊的名稱（22 §4〔推得：§1.2〕）。
		const lifecycle = (await queryAudit(database.db, { scope: 'project', projectId: project.id, targetId: personal.token.id })).events.map(event => [event.action, event.details?.name, event.details?.previousName ?? null])
		expect(lifecycle).toEqual([['project.token_updated', 'Release bot', 'Release script'], ['project.token_created', 'Release script', null]])
		// 平台層級的紀錄不記 token 的名稱（名稱是專案的資料）。
		expect((await database.db.selectFrom('audit_log').select('actor_token_name').where('scope', '=', 'platform').where('project_id', '=', project.id).where('actor_token_id', '=', personal.token.id).execute()).map(row => row.actor_token_name)).toEqual([null])
		// 依 token、依帳號篩選。
		expect((await queryAudit(database.db, { scope: 'project', projectId: project.id, actorTokenId: personal.token.id })).events.map(event => event.action)).toEqual(['project.state_changed', 'project.role_created'])
		expect((await queryAudit(database.db, { scope: 'project', projectId: project.id, actorAccountId: owner.id })).events.map(event => event.action)).toEqual(['project.token_updated', 'project.state_changed', 'project.role_created', 'project.token_created'])

		// 平台這一層不給 token 的名稱；專案刪除之後照樣分得出是個人 token。
		await projects.beginDelete(project.slug, { confirmName: 'Via' }, admin.actor)
		await projects.finishDelete(project.id, admin.actor, {}, [deleteProjectTokens])
		const [archived] = (await queryAudit(database.db, { projectId: project.id, actions: ['project.archived'] })).events
		expect(archived!.actor).toEqual({ kind: 'account', accountId: owner.id, label: `token:${personal.token.id}`, username: owner.username, displayName: owner.displayName, token: { id: personal.token.id, type: 'personal' } })
	})

	it('pages newest first with a cursor, through events in the same millisecond, and filters by event, target and time', async () => {
		const projectId = `page-${unique()}`
		const at = Date.UTC(2026, 10, 25, 1, 0, 0)
		for (let index = 0; index < 7; index++)
			await recordAudit(database.db, { actor: { kind: 'system' }, action: index % 2 === 0 ? 'project.member_added' : 'project.member_removed', scope: 'project', projectId, target: { kind: 'account', id: `a-${index}` }, details: { index } }, index < 5 ? at : at + 60_000)
		const seen: number[] = []
		let cursor: string | undefined
		for (let page = 0; page < 10; page++) {
			const result = await queryAudit(database.db, { scope: 'project', projectId, limit: 3, ...(cursor !== undefined ? { cursor } : {}) })
			seen.push(...result.events.map(event => event.details!.index as number))
			if (result.nextCursor === null) break
			cursor = result.nextCursor
		}
		expect(seen).toEqual([6, 5, 4, 3, 2, 1, 0])
		expect((await queryAudit(database.db, { scope: 'project', projectId, actions: ['project.member_removed'] })).events.map(event => event.details!.index)).toEqual([5, 3, 1])
		expect((await queryAudit(database.db, { scope: 'project', projectId, targetKind: 'account', targetId: 'a-2' })).events.map(event => event.details!.index)).toEqual([2])
		expect((await queryAudit(database.db, { scope: 'project', projectId, since: at + 1 })).events.map(event => event.details!.index)).toEqual([6, 5])
		expect((await queryAudit(database.db, { scope: 'project', projectId, until: at + 1 })).events.map(event => event.details!.index)).toEqual([4, 3, 2, 1, 0])
		expect((await queryAudit(database.db, { scope: 'project', projectId, actions: [] })).events).toEqual([])
		// 專案的紀錄不出現在平台這一層，反之亦然。
		expect((await queryAudit(database.db, { scope: 'platform', projectId })).events).toEqual([])
		await expect(queryAudit(database.db, { scope: 'project', projectId, cursor: 'bm90LWEtY3Vyc29y' })).rejects.toBeInstanceOf(AuditQueryError)
		await expect(queryAudit(database.db, { scope: 'project', projectId, cursor: '!!' })).rejects.toMatchObject({ code: 'audit.invalid_cursor' })
	})

	it('never stores secrets in the details: secret-shaped text is masked and secret field names are refused', async () => {
		const tokenText = `specdesk_tk_${'a'.repeat(10)}_${'b'.repeat(52)}`
		const pem = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----'
		expect(sanitizeAuditDetails({
			name: `pasted ${tokenText} by mistake`,
			key: `before ${pem} after`,
			remote: 'https://bot:ghp_abcdefghijklmnopqrstuvwxyz0123@github.com/team/spec.git',
			header: 'Authorization: Bearer abcdefghijklmnop',
			setup: `specdesk_setup_${'c'.repeat(52)}`,
			list: [tokenText, 'plain'],
			count: 3,
		})).toEqual({
			name: 'pasted <redacted> by mistake',
			key: 'before <redacted> after',
			remote: 'https://<redacted>@github.com/team/spec.git',
			header: 'Authorization: Bearer <redacted>',
			setup: '<redacted>',
			list: ['<redacted>', 'plain'],
			count: 3,
		})
		for (const key of ['token', 'password', 'privateKey', 'secretHash', 'Secret', 'apiKey', 'api_key', 'accessToken', 'refreshToken', 'sessionCookie', 'setupToken', 'secretValue', 'credentialData', 'PASSWORD'])
			expect(() => sanitizeAuditDetails({ [key]: 'x' }), key).toThrow(/names a secret/u)
		// 布林和數字帶不了機密：`passwordCleared: true` 這種旗標照樣記。
		expect(sanitizeAuditDetails({ passwordCleared: true, secretCount: 0 })).toEqual({ passwordCleared: true, secretCount: 0 })
	})

	it('summarizes an error by its code and failure class whenever the error carries them, never by its message (D205)', () => {
		const raw = 'fatal: unable to access https://git.internal.example/: Could not resolve host'
		expect(auditErrorSummary(new RepositoryError('repository.write_failed', raw, { failure: 'auth', detail: raw }))).toBe('repository.write_failed (auth)')
		expect(auditErrorSummary(Object.assign(new Error(raw), { code: 'ENOENT' }))).toBe('ENOENT')
		class UnopenableThingError extends Error { override name = 'UnopenableThingError' }
		expect(auditErrorSummary(new UnopenableThingError(raw))).toBe('UnopenableThingError')
		expect(auditErrorSummary(Object.assign(new Error(raw), { failure: 'network' }))).toBe('unexpected_error (network)')
		expect(auditErrorSummary(Object.assign(new Error(raw), { reason: 'timeout' }))).toBe('unexpected_error (timeout)')
		expect(auditErrorSummary(new Error(raw))).toBe('unexpected_error')
		expect(auditErrorSummary(Object.assign(new Error(raw), { code: raw, failure: raw }))).toBe('unexpected_error')
	})

	it('masks credentials in credential positions and leaves ordinary text alone (no over- or under-redaction)', () => {
		const hex40 = '0123456789abcdef0123456789abcdef01234567'
		const jwtish = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'
		// 一般的文字不遮。
		const ordinary = {
			team: 'Bearer Analytics Platform',
			review: 'Bearer instruments review',
			ssh: 'ssh://git@github.com:2222/team/spec.git',
			scp: 'git@github.com:team/spec.git',
			port: 'https://git.example.com:8443/team/spec.git',
			userOnly: 'https://bot@github.com/team/spec.git',
			plainHex: `commit ${hex40}`,
			sentence: 'The token rotation is next week',
		}
		expect(sanitizeAuditDetails(ordinary)).toEqual(ordinary)
		// 憑證的位置和長得像憑證的值要遮。
		expect(sanitizeAuditDetails({
			bearer: `Bearer ${jwtish}`,
			authBasic: 'Authorization: Basic Ym90Omh1bnRlcjI=',
			authToken: `authorization: token ${hex40}`,
			query: 'https://example.com/repo.git?password=hunter2hunter2&ref=main',
			queryAccess: 'https://example.com/api?access_token=abc123def456&page=2',
			privateToken: `PRIVATE-TOKEN: ${hex40}`,
			gitea: `token=${hex40}`,
			keyLine: 'api_key: sk-live-0123456789',
			pemNoEnd: '-----BEGIN RSA PRIVATE KEY-----\nMIIabc',
			gitlab: 'glpat-abcdefghij0123456789',
		})).toEqual({
			bearer: 'Bearer <redacted>',
			authBasic: 'Authorization: Basic <redacted>',
			authToken: 'authorization: token <redacted>',
			query: 'https://example.com/repo.git?password=<redacted>&ref=main',
			queryAccess: 'https://example.com/api?access_token=<redacted>&page=2',
			privateToken: 'PRIVATE-TOKEN: <redacted>',
			gitea: 'token=<redacted>',
			keyLine: 'api_key: <redacted>',
			pemNoEnd: '<redacted>',
			gitlab: '<redacted>',
		})
	})

	it('masks secret-shaped text at every write point: project and role names, token names, the token name recorded with an action', async () => {
		const tokenText = `specdesk_tk_${'a'.repeat(10)}_${'b'.repeat(52)}`
		const pat = 'ghp_abcdefghijklmnopqrstuvwxyz0123'
		const admin = await account({ admin: true })
		const owner = await account()
		// 專案名稱貼了 token：照樣建立專案，紀錄裡遮掉。
		const { project } = await projects.createProject({ name: `Oops ${tokenText}`.slice(0, 90), slug: `oops-${unique()}`, assignments: [{ accountId: owner.id, templates: ['project-admin'] }] }, admin.actor)
		const role = await projects.createRole(project.slug, { name: `R ${pat}`.slice(0, 50), permissions: [] }, owner.actor)
		await projects.updateRole(project.slug, role.id, { name: 'Renamed' }, owner.actor)
		const created = await tokens.create(project.slug, { name: `CI ${pat}`, type: 'personal', expiresAt: Date.now() + 30 * DAY_MS, permissions: ['project.admin'] }, owner.actor)
		await tokens.update(project.slug, created.token.id, { name: `CI2 ${pat}` }, owner.actor)
		const viaToken: ProjectActor = { kind: 'account', accountId: owner.id, via: { tokenId: created.token.id, projectId: project.id, permissions: ['project.admin'] } }
		await projects.createRole(project.slug, { name: 'Scripted', permissions: [] }, viaToken)
		const stored = JSON.stringify(await database.db.selectFrom('audit_log').selectAll().where('project_id', '=', project.id).execute())
		expect(stored).not.toContain(tokenText.slice(0, 70))
		expect(stored).not.toContain(pat)
		expect(stored).not.toContain(admin.setupToken)
		expect(stored).toContain('<redacted>')
	})

	it('migration 7 fills in the token of earlier entries made through a token, and leaves the type empty when the token is gone', async () => {
		const scratch = await createTestDatabase(kind)
		try {
			const db = await scratch.open()
			await migrateToLatest(db, PLATFORM_MIGRATIONS.slice(0, 6))
			const now = Date.now()
			await db.db.insertInto('accounts').values({ id: 'acc-1', username: 'old', display_name: 'Old', email: null, is_admin: 0, deactivated_at: null, credentials_revoked_at: null, created_at: now, updated_at: now }).execute()
			await db.db.insertInto('projects').values({ id: 'prj-1', slug: 'old', name: 'Old', phase: 'setup', archived_at: null, credentials_failed_at: null, deleting_at: null, created_by: null, created_at: now, updated_at: now }).execute()
			await db.db.insertInto('project_tokens').values({ id: 'tok-1', public_id: 'pub1', project_id: 'prj-1', account_id: 'acc-1', type: 'agent', name: 'Agent', secret_hash: 'x', role_scoped: 0, created_at: now, expires_at: now + DAY_MS, last_used_at: null, revoked_at: null, revoked_by: null, revoked_reason: null }).execute()
			const row = (id: string, label: string | null) => ({ id, occurred_at: now, scope: 'project', project_id: 'prj-1', actor_kind: 'account', actor_account_id: 'acc-1', actor_label: label, action: 'project.role_created', target_kind: null, target_id: null, details: null })
			// 版本 6 的表格還沒有 token 的兩欄：直接寫 SQL 的欄位。
			const legacy = db.db as unknown as { insertInto: (table: string) => { values: (values: Record<string, unknown>) => { execute: () => Promise<unknown> } } }
			await legacy.insertInto('audit_log').values(row('log-1', 'token:tok-1')).execute()
			await legacy.insertInto('audit_log').values(row('log-2', 'token:tok-gone')).execute()
			await legacy.insertInto('audit_log').values(row('log-3', null)).execute()
			await migrateToLatest(db, PLATFORM_MIGRATIONS)
			const rows = await db.db.selectFrom('audit_log').select(['id', 'actor_token_id', 'actor_token_type']).orderBy('id').execute()
			expect(rows).toEqual([
				{ id: 'log-1', actor_token_id: 'tok-1', actor_token_type: 'agent' },
				{ id: 'log-2', actor_token_id: 'tok-gone', actor_token_type: null },
				{ id: 'log-3', actor_token_id: null, actor_token_type: null },
			])
		}
		finally {
			await scratch.dispose()
		}
	})
})
