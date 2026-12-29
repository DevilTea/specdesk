import { randomBytes } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { listAudit } from '../src/platform/accounts/audit'
import { AccountService } from '../src/platform/accounts/service'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest } from '../src/platform/database/migrator'
import { ProjectError, ProjectService, type ProjectActor } from '../src/platform/projects/service'
import { ProjectStateError } from '../src/platform/projects/state'
import { SecretKeyring } from '../src/platform/secret-key'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'

// 驗收依據：29 §2（平台管理員不自動看到專案內容、可以把自己或別人加成專案管理並記進 audit log、停用讓成員關係失效、
// 恢復後回來、沒有專案管理時標成沒有人管理）、§6（建立專案、建立者預設的職責）、§7（封存、刪除）、§8（狀態）；22 §1.1
// （職責是一組權限、聯集、至少一位專案管理、修改只限專案管理並記進 audit log）；D117、D122、D131、D136、D181、D187、
// D192。SQLite 和 PostgreSQL 跑同一份。

const ADMINS_ONLY = { projectCreators: 'admins' } as const
const EVERYONE = { projectCreators: 'everyone' } as const
const CLI: ProjectActor = { kind: 'cli', label: 'tester' }

function code(error: unknown): string | undefined {
	return error instanceof ProjectError || error instanceof ProjectStateError ? error.code : undefined
}

async function refusal(promise: Promise<unknown>): Promise<string | undefined> {
	try {
		await promise
		return undefined
	}
	catch (error) {
		if (code(error) === undefined) throw error
		return code(error)
	}
}

describe.each(TEST_DATABASE_KINDS)('projects, members and roles on %s', (kind) => {
	let target: TestDatabaseTarget
	let database: PlatformDatabase
	let accounts: AccountService
	let projects: ProjectService

	beforeAll(async () => {
		target = await createTestDatabase(kind)
		database = await target.open()
		await migrateToLatest(database, PLATFORM_MIGRATIONS)
		accounts = new AccountService({ db: database.db, signer: SecretKeyring.fromKeys(randomBytes(32)).sessions, policy: { passwordMinLength: 12, signInRateLimit: { maxAttempts: 10, windowSeconds: 60 } } })
		projects = new ProjectService({ db: database.db, policy: ADMINS_ONLY })
	})

	afterAll(async () => {
		await target.dispose()
	})

	const unique = () => randomBytes(4).toString('hex')
	const slug = () => `p-${unique()}`

	async function account(options: Readonly<{ admin?: boolean }> = {}): Promise<Readonly<{ id: string; actor: ProjectActor }>> {
		const created = await accounts.createAccount({ username: `u-${unique()}`, admin: options.admin === true }, { kind: 'system' })
		return { id: created.account.id, actor: { kind: 'account', accountId: created.account.id } }
	}

	async function roleId(projectSlug: string, name: string): Promise<string> {
		return (await projects.listRoles(projectSlug, CLI)).find(role => role.name === name)!.id
	}

	async function rows(table: 'project_members' | 'project_roles' | 'project_member_roles', projectId: string): Promise<number> {
		return (await database.db.selectFrom(table).select('project_id').where('project_id', '=', projectId).execute()).length
	}

	it('creates a project only as the platform policy allows, in setup, with the template roles (29 §6, D131, D192)', async () => {
		const admin = await account({ admin: true })
		const user = await account()
		// 預設只有平台管理員能建立（D192）。
		expect(await refusal(projects.createProject({ name: 'Nope', slug: slug() }, user.actor))).toBe('project.creation_not_allowed')
		const created = await projects.createProject({ name: '訂單系統', slug: slug() }, admin.actor)
		expect(created.project).toMatchObject({ name: '訂單系統', phase: 'setup', states: ['setup'], archived: false, unmanaged: false })
		expect(created.project.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u)
		expect(created.roles.map(role => role.name)).toEqual(['PM', 'UX', '前端', '後端', 'QA', 'Release 負責人', '專案設定', '專案管理'])
		// 建立者預設得到「專案管理」和「專案設定」（D131）。
		expect(created.members).toHaveLength(1)
		const creator = created.members[0]!
		expect(creator.accountId).toBe(admin.id)
		expect(creator.roleIds.map(id => created.roles.find(role => role.id === id)!.name).sort()).toEqual(['專案管理', '專案設定'].sort())
		expect(new Set(creator.permissions)).toEqual(new Set(['project.admin', 'config.write', 'config.approve', 'config.finalize', 'changeset.merge']))
		const [event] = await listAudit(database.db, { targetId: created.project.id })
		expect(event).toMatchObject({ scope: 'platform', projectId: created.project.id, action: 'project.created', actor: { kind: 'account', accountId: admin.id } })

		// `everyone` 時任何啟用中的帳號都能建立；停用中的帳號不行。
		const open = new ProjectService({ db: database.db, policy: EVERYONE })
		expect((await open.createProject({ name: 'Mine', slug: slug() }, user.actor)).members[0]!.accountId).toBe(user.id)
		await accounts.deactivate(user.id, { kind: 'system' })
		expect(await refusal(open.createProject({ name: 'Mine too', slug: slug() }, user.actor))).toBe('project.creation_not_allowed')
		// CLI 不受政策限制，但一定要指派專案管理。
		expect(await refusal(projects.createProject({ name: 'Headless', slug: slug() }, CLI))).toBe('project.no_admin')
	})

	it('lets the wizard give 專案管理 and 專案設定 to someone else, never to nobody (D131, 22 §1.1)', async () => {
		const admin = await account({ admin: true })
		const lead = await account()
		const created = await projects.createProject({ name: 'For the lead', slug: slug(), assignments: [{ accountId: lead.id, templates: ['project-admin', 'project-settings'] }] }, admin.actor)
		expect(created.members.map(member => member.accountId)).toEqual([lead.id])
		expect(await projects.membership(created.project.id, admin.id)).toBeUndefined()
		expect(await refusal(projects.createProject({ name: 'Settings only', slug: slug(), assignments: [{ accountId: admin.id, templates: ['project-settings'] }] }, admin.actor))).toBe('project.no_admin')
		const gone = await account()
		await accounts.deactivate(gone.id, { kind: 'system' })
		expect(await refusal(projects.createProject({ name: 'Inactive lead', slug: slug(), assignments: [{ accountId: gone.id, templates: ['project-admin'] }] }, admin.actor))).toBe('project.account_deactivated')
		expect(await refusal(projects.createProject({ name: 'Nobody', slug: slug(), assignments: [{ accountId: 'missing', templates: ['project-admin'] }] }, admin.actor))).toBe('project.account_not_found')
		expect(await refusal(projects.createProject({ name: 'Bad template', slug: slug(), assignments: [{ accountId: admin.id, templates: ['project-admin', 'owner'] }] }, admin.actor))).toBe('project.invalid_role')
	})

	it('checks slugs: format, uniqueness and never the shape of a project ID', async () => {
		const admin = await account({ admin: true })
		for (const bad of ['', 'Upper', '-lead', 'trail-', 'under_score', 'a'.repeat(41), 'sp ace', '019a0000-0000-7000-8000-000000000000'])
			expect(await refusal(projects.createProject({ name: 'X', slug: bad }, admin.actor)), bad).toBe('project.invalid_slug')
		const taken = slug()
		const created = await projects.createProject({ name: 'X', slug: `  ${taken}  ` }, admin.actor)
		expect(created.project.slug).toBe(taken)
		expect(await refusal(projects.createProject({ name: 'Y', slug: taken }, admin.actor))).toBe('project.slug_taken')
		expect((await projects.findProject(taken))?.id).toBe(created.project.id)
		expect(await refusal(projects.createProject({ name: '', slug: slug() }, admin.actor))).toBe('project.invalid_name')
		expect(await refusal(projects.createProject({ name: 'two\nlines', slug: slug() }, admin.actor))).toBe('project.invalid_name')
	})

	it('gives a member the union of their roles, and only the baseline with none (22 §1.1, D122)', async () => {
		const admin = await account({ admin: true })
		const member = await account()
		const { project } = await projects.createProject({ name: 'Union', slug: slug() }, admin.actor)
		const ux = await roleId(project.slug, 'UX')
		const backend = await roleId(project.slug, '後端')
		const added = await projects.addMember(project.slug, { accountId: member.id, roleIds: [ux, backend] }, admin.actor)
		const roles = await projects.listRoles(project.slug, member.actor)
		const expected = new Set([...roles.find(role => role.id === ux)!.permissions, ...roles.find(role => role.id === backend)!.permissions])
		expect(new Set(added.permissions)).toEqual(expected)
		expect(new Set((await projects.membership(project.id, member.id))!.permissions)).toEqual(expected)
		// 沒有職責的成員只有基本能力（讀取、留言），沒有任何權限 key。
		await projects.setMemberRoles(project.slug, member.id, [], admin.actor)
		expect(await projects.membership(project.id, member.id)).toMatchObject({ roleIds: [], permissions: [] })
		// 自訂職責、撰寫指引、改權限都即時反映在成員的權限上。
		const custom = await projects.createRole(project.slug, { name: 'API 審查', permissions: ['api.approve', 'api.finalize'], guidance: '只審 API，不寫。' }, admin.actor)
		expect(custom).toMatchObject({ name: 'API 審查', guidance: '只審 API，不寫。', template: null, permissions: ['api.approve', 'api.finalize'] })
		await projects.setMemberRoles(project.slug, member.id, [custom.id], admin.actor)
		await projects.updateRole(project.slug, custom.id, { permissions: ['api.approve'] }, admin.actor)
		expect((await projects.membership(project.id, member.id))!.permissions).toEqual(['api.approve'])
		expect(await refusal(projects.createRole(project.slug, { name: 'Odd', permissions: ['workspace.read'] }, admin.actor))).toBe('project.unknown_permission')
		expect(await refusal(projects.createRole(project.slug, { name: 'API 審查', permissions: [] }, admin.actor))).toBe('project.role_name_taken')
		expect((await projects.createRole(project.slug, { name: 'QA 2', template: 'qa' }, admin.actor)).permissions).toEqual(roles.find(role => role.name === 'QA')!.permissions)
	})

	it('refuses to remove the last project administrator, by any route (22 §1.1)', async () => {
		const admin = await account({ admin: true })
		const { project } = await projects.createProject({ name: 'Last admin', slug: slug() }, admin.actor)
		const adminRole = await roleId(project.slug, '專案管理')
		const settingsRole = await roleId(project.slug, '專案設定')
		expect(await refusal(projects.removeMember(project.slug, admin.id, admin.actor))).toBe('project.last_admin')
		expect(await refusal(projects.setMemberRoles(project.slug, admin.id, [settingsRole], admin.actor))).toBe('project.last_admin')
		expect(await refusal(projects.updateRole(project.slug, adminRole, { permissions: ['config.write'] }, admin.actor))).toBe('project.last_admin')
		expect(await refusal(projects.deleteRole(project.slug, adminRole, admin.actor))).toBe('project.last_admin')
		// 任何一個擁有 project.admin 的職責都算（不只叫「專案管理」的那個）。
		const steward = await projects.createRole(project.slug, { name: 'Steward', permissions: ['project.admin', 'config.write'] }, admin.actor)
		await projects.setMemberRoles(project.slug, admin.id, [steward.id], admin.actor)
		expect(await refusal(projects.deleteRole(project.slug, steward.id, admin.actor))).toBe('project.last_admin')
		// 有第二位專案管理之後，第一位可以移除。
		const second = await account()
		await projects.addMember(project.slug, { accountId: second.id, roleIds: [adminRole] }, admin.actor)
		await projects.removeMember(project.slug, admin.id, second.actor)
		expect((await projects.listMembers(project.slug, second.actor)).map(member => member.accountId)).toEqual([second.id])
		expect(await rows('project_member_roles', project.id)).toBe(1)
	})

	it('lets deactivation leave a project unmanaged, flags it from the data, and brings memberships back on restore (29 §2, D187)', async () => {
		const admin = await account({ admin: true })
		const lead = await account()
		const other = await account()
		const { project } = await projects.createProject({ name: 'Unmanaged', slug: slug(), assignments: [{ accountId: lead.id, templates: ['project-admin'] }] }, admin.actor)
		const ux = await roleId(project.slug, 'UX')
		await projects.addMember(project.slug, { accountId: other.id, roleIds: [ux] }, lead.actor)
		// 別的程序（CLI）停用：這個 ProjectService 沒有收到任何事件，照樣從資料判斷。
		const elsewhere = new AccountService({ db: (await target.open()).db, signer: SecretKeyring.fromKeys(randomBytes(32)).sessions, policy: { passwordMinLength: 12, signInRateLimit: { maxAttempts: 10, windowSeconds: 60 } } })
		await elsewhere.deactivate(lead.id, { kind: 'cli', label: 'ops' })
		expect((await projects.findProject(project.slug))!.unmanaged).toBe(true)
		expect(await projects.membership(project.id, lead.id)).toBeUndefined()
		// 停用中的帳號不是成員：和專案不存在一樣。
		expect(await refusal(projects.addMember(project.slug, { accountId: admin.id }, lead.actor))).toBe('project.not_found')
		const listed = (await projects.listAllProjects(admin.actor)).find(item => item.id === project.id)!
		expect(listed).toMatchObject({ unmanaged: true, memberCount: 1, admins: [{ accountId: lead.id, active: false }] })
		expect((await projects.listMembers(project.slug, CLI)).find(member => member.accountId === lead.id)).toMatchObject({ active: false, permissions: [] })
		// 一位停用、一位啟用時，啟用的那位就是「最後一位」，不能移除。
		const adminRole = await roleId(project.slug, '專案管理')
		await projects.setMemberRoles(project.slug, other.id, [ux, adminRole], CLI)
		expect((await projects.findProject(project.slug))!.unmanaged).toBe(false)
		expect(await refusal(projects.setMemberRoles(project.slug, other.id, [ux], other.actor))).toBe('project.last_admin')
		await projects.setMemberRoles(project.slug, other.id, [ux], CLI).catch(() => undefined)
		// 恢復之後成員關係和職責都回來（29 §2）。
		await accounts.restore(lead.id, { kind: 'system' })
		expect((await projects.membership(project.id, lead.id))!.roleIds).toEqual([adminRole])
		expect((await projects.findProject(project.slug))!.unmanaged).toBe(false)
	})

	it('answers platform-administrator actions of someone who cannot see the project as if it did not exist, so slugs cannot be probed, and refuses a member', async () => {
		const admin = await account({ admin: true })
		const user = await account()
		const { project } = await projects.createProject({ name: 'Probe', slug: slug() }, admin.actor)
		await projects.archive(project.slug, admin.actor)
		for (const target of [project.slug, 'no-such-project']) {
			expect(await refusal(projects.assignProjectAdmin(target, { accountId: user.id }, user.actor)), target).toBe('project.not_found')
			expect(await refusal(projects.beginDelete(target, { confirmName: 'Probe' }, user.actor)), target).toBe('project.not_found')
			expect(await refusal(projects.checkDelete(target, { confirmName: 'Probe' }, user.actor)), target).toBe('project.not_found')
		}
		// 成員本來就看得到專案：得到權限的拒絕。
		await projects.unarchive(project.slug, admin.actor)
		await projects.addMember(project.slug, { accountId: user.id }, admin.actor)
		await projects.archive(project.slug, admin.actor)
		expect(await refusal(projects.assignProjectAdmin(project.slug, { accountId: user.id }, user.actor))).toBe('platform.admin_required')
		expect(await refusal(projects.beginDelete(project.slug, { confirmName: 'Probe' }, user.actor))).toBe('platform.admin_required')
		expect(await refusal(projects.checkDelete(project.slug, { confirmName: 'Probe' }, user.actor))).toBe('platform.admin_required')
		// 權限的拒絕沒有碰到那一列（沒有開始刪除）。
		expect(await projects.projectState(project.id)).toMatchObject({ archived: true, deleted: false })
	})

	it('lets a platform administrator add themselves as 專案管理, recorded in the platform audit log (29 §2)', async () => {
		const creator = await account({ admin: true })
		const platformAdmin = await account({ admin: true })
		const user = await account()
		const { project } = await projects.createProject({ name: 'Rescue', slug: slug() }, creator.actor)
		// 平台管理員不是成員時看不到專案內容：沒有成員資格、沒有任何專案權限，也不能管理成員。
		expect(await projects.membership(project.id, platformAdmin.id)).toBeUndefined()
		expect((await projects.getProject(project.slug, platformAdmin.actor)).membership).toBeNull()
		expect(await refusal(projects.addMember(project.slug, { accountId: user.id }, platformAdmin.actor))).toBe('auth.scope_denied')
		// 不是成員的人看到的是 404，和專案不存在一樣，不能拿 slug 探測（D196）。
		expect(await refusal(projects.getProject(project.slug, user.actor))).toBe('project.not_found')
		expect(await refusal(projects.getProject('no-such-project', user.actor))).toBe('project.not_found')
		expect(await refusal(projects.addMember(project.slug, { accountId: user.id }, user.actor))).toBe('project.not_found')
		// 專案層級的紀錄只給成員：平台管理員把自己加進專案之後才看得到（29 §2）。
		expect(await refusal(projects.projectAudit(project.slug, platformAdmin.actor))).toBe('project.not_found')
		// 一般使用者不能指派專案管理；不是成員，看到的也是專案不存在。
		expect(await refusal(projects.assignProjectAdmin(project.slug, { accountId: user.id }, user.actor))).toBe('project.not_found')
		const assigned = await projects.assignProjectAdmin(project.slug, { accountId: platformAdmin.id }, platformAdmin.actor)
		expect(assigned.permissions).toContain('project.admin')
		// 專案的操作紀錄也記下成員的變更（22 §4），專案的成員看得到平台管理員加進了專案。
		expect((await projects.projectAudit(project.slug, platformAdmin.actor)).map(item => [item.action, item.target?.id, item.details?.adminAssignment ?? null]))
			.toEqual([['project.member_added', platformAdmin.id, true], ['project.created', project.id, null]])
		const [event] = await listAudit(database.db, { targetId: platformAdmin.id })
		expect(event).toMatchObject({ scope: 'platform', projectId: project.id, action: 'project.admin_assigned', actor: { kind: 'account', accountId: platformAdmin.id }, details: { self: true, addedAsMember: true, roleName: '專案管理' } })
		// 指派別人也記進平台 audit log。
		await projects.assignProjectAdmin(project.slug, { accountId: user.id }, platformAdmin.actor)
		expect((await listAudit(database.db, { targetId: user.id }))[0]).toMatchObject({ action: 'project.admin_assigned', details: { self: false } })
	})

	it('records member and role changes in the project audit log (22 §1.1, §4)', async () => {
		const admin = await account({ admin: true })
		const member = await account()
		const { project } = await projects.createProject({ name: 'Audit', slug: slug() }, admin.actor)
		await projects.addMember(project.slug, { accountId: member.id }, admin.actor)
		const role = await projects.createRole(project.slug, { name: 'Reader', permissions: [] }, admin.actor)
		await projects.setMemberRoles(project.slug, member.id, [role.id], admin.actor)
		await projects.deleteRole(project.slug, role.id, admin.actor)
		await projects.removeMember(project.slug, member.id, admin.actor)
		const events = await projects.projectAudit(project.slug, admin.actor)
		expect(events.map(event => event.action)).toEqual(['project.member_removed', 'project.role_deleted', 'project.member_roles_changed', 'project.role_created', 'project.member_added', 'project.created'])
		expect(events.every(event => event.scope === 'project' && event.projectId === project.id && event.actor.accountId === admin.id)).toBe(true)
		// 平台的 audit log 不列專案層級的紀錄。
		expect((await listAudit(database.db, { projectId: project.id })).map(event => event.action)).toEqual(['project.created'])
	})

	it('moves through the 29 §8 states and records each transition (D181)', async () => {
		const admin = await account({ admin: true })
		const { project } = await projects.createProject({ name: 'States', slug: slug() }, admin.actor)
		expect(await refusal(projects.setCredentialsFailed(project.slug, true, CLI))).toBe('project.invalid_transition')
		expect(await refusal(projects.markInitialized(project.slug, CLI))).toBe('project.invalid_transition')
		expect((await projects.completeSetup(project.slug, { workspaceFound: false }, CLI)).states).toEqual(['uninitialized'])
		expect(await refusal(projects.completeSetup(project.slug, { workspaceFound: true }, CLI))).toBe('project.invalid_transition')
		expect((await projects.setCredentialsFailed(project.slug, true, CLI)).states).toEqual(['credentials_failed'])
		// 認證失效解除後回到原本的階段。
		expect((await projects.setCredentialsFailed(project.slug, false, CLI)).states).toEqual(['uninitialized'])
		expect((await projects.markInitialized(project.slug, CLI)).states).toEqual(['ready'])
		const other = await projects.createProject({ name: 'Found', slug: slug() }, admin.actor)
		expect((await projects.completeSetup(other.project.slug, { workspaceFound: true }, CLI)).states).toEqual(['ready'])
		const transitions = (await projects.projectAudit(project.slug, CLI)).filter(event => event.action === 'project.state_changed').map(event => event.details)
		expect(transitions.reverse()).toEqual([
			{ from: ['setup'], to: ['uninitialized'] },
			{ from: ['uninitialized'], to: ['credentials_failed'] },
			{ from: ['credentials_failed'], to: ['uninitialized'] },
			{ from: ['uninitialized'], to: ['ready'] },
		])
	})

	it('archives a project read-only and unarchives it, by its administrators or a platform administrator (29 §7)', async () => {
		const creator = await account({ admin: true })
		const platformAdmin = await account({ admin: true })
		const member = await account()
		const { project } = await projects.createProject({ name: 'Archive me', slug: slug() }, creator.actor)
		await projects.addMember(project.slug, { accountId: member.id }, creator.actor)
		expect(await refusal(projects.archive(project.slug, member.actor))).toBe('auth.scope_denied')
		const archived = await projects.archive(project.slug, creator.actor)
		expect(archived).toMatchObject({ archived: true, states: ['archived'] })
		expect(await refusal(projects.archive(project.slug, creator.actor))).toBe('project.archived')
		// 封存時不能增加存取：新增成員、給職責、新增或擴大職責（CLI 一樣，D197）。
		const ux = await roleId(project.slug, 'UX')
		const adminRole = await roleId(project.slug, '專案管理')
		expect(await refusal(projects.addMember(project.slug, { accountId: platformAdmin.id }, creator.actor))).toBe('project.archived')
		expect(await refusal(projects.createRole(project.slug, { name: 'Late' }, CLI))).toBe('project.archived')
		expect(await refusal(projects.assignProjectAdmin(project.slug, { accountId: platformAdmin.id }, platformAdmin.actor))).toBe('project.archived')
		expect(await refusal(projects.setMemberRoles(project.slug, member.id, [ux], creator.actor))).toBe('project.archived')
		expect(await refusal(projects.updateRole(project.slug, ux, { permissions: ['api.write'] }, creator.actor))).toBe('project.archived')
		expect(await refusal(projects.updateRole(project.slug, ux, { name: 'UX 2' }, creator.actor))).toBe('project.archived')
		// 但可以縮減存取（D197），仍受最後一位專案管理的限制。
		expect(await refusal(projects.setMemberRoles(project.slug, creator.id, [], creator.actor))).toBe('project.last_admin')
		expect(await refusal(projects.removeMember(project.slug, creator.id, creator.actor))).toBe('project.last_admin')
		expect(await refusal(projects.deleteRole(project.slug, adminRole, creator.actor))).toBe('project.last_admin')
		await projects.updateRole(project.slug, ux, { permissions: ['ui.write'] }, creator.actor)
		await projects.deleteRole(project.slug, await roleId(project.slug, 'QA'), creator.actor)
		// 讀取照常。
		expect(await projects.listMembers(project.slug, member.actor)).toHaveLength(2)
		await projects.removeMember(project.slug, member.id, creator.actor)
		expect(await projects.membership(project.id, member.id)).toBeUndefined()
		// 不是成員的平台管理員可以解除封存。
		expect(await projects.unarchive(project.slug, platformAdmin.actor)).toMatchObject({ archived: false, states: ['setup'] })
		expect(await refusal(projects.unarchive(project.slug, platformAdmin.actor))).toBe('project.not_archived')
		await projects.addMember(project.slug, { accountId: platformAdmin.id }, creator.actor)
		const events = (await listAudit(database.db, { projectId: project.id })).map(event => [event.action, event.actor.accountId])
		expect(events.slice(0, 2)).toEqual([['project.unarchived', platformAdmin.id], ['project.archived', creator.id]])
		// 封存和解除封存也記進專案的操作紀錄（29 §8）。
		const transitions = (await projects.projectAudit(project.slug, creator.actor)).filter(event => event.action === 'project.state_changed').map(event => event.details)
		expect(transitions.slice(0, 2)).toEqual([{ from: ['archived'], to: ['setup'] }, { from: ['setup'], to: ['archived'] }])
	})

	it('deletes only an archived project, only for a platform administrator who types its name (29 §7, D136)', async () => {
		const creator = await account()
		const platformAdmin = await account({ admin: true })
		const { project } = await new ProjectService({ db: database.db, policy: EVERYONE }).createProject({ name: '要刪掉的專案', slug: slug() }, creator.actor)
		await projects.createRole(project.slug, { name: 'Extra', permissions: ['api.write'] }, creator.actor)
		expect(await refusal(projects.beginDelete(project.slug, { confirmName: '要刪掉的專案' }, platformAdmin.actor))).toBe('project.not_archived')
		await projects.archive(project.slug, creator.actor)
		// 專案管理不是平台管理員：不能刪。
		expect(await refusal(projects.beginDelete(project.slug, { confirmName: '要刪掉的專案' }, creator.actor))).toBe('platform.admin_required')
		expect(await refusal(projects.beginDelete(project.slug, { confirmName: CLI.kind }, { kind: 'cli', label: 'ops' }))).toBe('platform.admin_required')
		expect(await refusal(projects.beginDelete(project.slug, { confirmName: '要刪掉' }, platformAdmin.actor))).toBe('project.name_mismatch')
		expect(await refusal(projects.beginDelete(project.slug, { confirmName: project.slug }, platformAdmin.actor))).toBe('project.name_mismatch')
		const started = await projects.beginDelete(project.slug, { confirmName: ' 要刪掉的專案 ' }, platformAdmin.actor)
		expect(started).toEqual({ id: project.id, slug: project.slug, name: '要刪掉的專案' })
		// 刪除開始之後端點就消失。
		expect(await projects.findProject(project.slug)).toBeUndefined()
		expect(await projects.membership(project.id, creator.id)).toBeUndefined()
		expect(await projects.projectState(project.id)).toMatchObject({ deleted: true })
		expect(await refusal(projects.listMembers(project.slug, creator.actor))).toBe('project.not_found')
		// 平台管理員的清單照樣列出刪除中的專案，可以再刪一次；slug 還被佔著。
		expect((await projects.listAllProjects(platformAdmin.actor)).find(item => item.id === project.id)).toMatchObject({ deleting: true, states: ['deleted'] })
		expect(await refusal(projects.createProject({ name: 'Taken', slug: project.slug }, platformAdmin.actor))).toBe('project.slug_taken')
		// 中斷之後可以再開始一次（開始刪除只記一次）。
		await projects.beginDelete(project.slug, { confirmName: '要刪掉的專案' }, platformAdmin.actor)
		await projects.finishDelete(project.id, platformAdmin.actor, { remainingBackupRefs: [] })
		expect(await projects.projectState(project.id)).toBeUndefined()
		for (const table of ['project_members', 'project_roles', 'project_member_roles'] as const) expect(await rows(table, project.id), table).toBe(0)
		expect(await listAudit(database.db, { scope: 'project', projectId: project.id })).toEqual([])
		const platformEvents = (await listAudit(database.db, { projectId: project.id })).map(event => event.action)
		expect(platformEvents).toEqual(['project.deleted', 'project.delete_started', 'project.archived', 'project.created'])
		// 刪除之後 slug 可以重新使用。
		expect((await projects.createProject({ name: 'Again', slug: project.slug }, platformAdmin.actor)).project.id).not.toBe(project.id)
	})

	it('migration 6 removes the transitional local- projects of P0-08 with their tokens, members, roles and project log, and keeps the others (P0-09)', async () => {
		const scratch = await createTestDatabase(kind)
		try {
			const db = await scratch.open()
			await migrateToLatest(db, PLATFORM_MIGRATIONS.slice(0, 5))
			const before = new ProjectService({ db: db.db, policy: ADMINS_ONLY })
			const keeperAdmin = (await new AccountService({ db: db.db, signer: SecretKeyring.fromKeys(randomBytes(32)).sessions, policy: { passwordMinLength: 12, signInRateLimit: { maxAttempts: 10, windowSeconds: 60 } } }).createAccount({ username: 'keeper', admin: true }, { kind: 'system' })).account
			const kept = await before.createProject({ name: 'Kept', slug: 'kept' }, { kind: 'account', accountId: keeperAdmin.id })
			// P0-08 的過渡期專案那一列（`ensureTransitionalProject` 寫的樣子）。
			const id = `local-${'a'.repeat(24)}`
			const now = Date.now()
			await db.db.insertInto('projects').values({ id, slug: id, name: 'my-workspace', phase: 'ready', archived_at: null, credentials_failed_at: null, deleting_at: null, created_by: null, created_at: now, updated_at: now }).execute()
			await db.db.insertInto('project_roles').values({ id: `${id}-role`, project_id: id, name: '專案管理', guidance: '', template: 'project-admin', created_at: now, updated_at: now }).execute()
			await db.db.insertInto('project_role_permissions').values({ role_id: `${id}-role`, permission: 'project.admin' }).execute()
			await db.db.insertInto('project_members').values({ project_id: id, account_id: keeperAdmin.id, created_at: now }).execute()
			await db.db.insertInto('project_member_roles').values({ project_id: id, account_id: keeperAdmin.id, role_id: `${id}-role` }).execute()
			// P0-07 的 token：過渡期專案的成員替自己發的，帶限定的職責和選定的權限。
			await db.db.insertInto('project_tokens').values({ id: `${id}-token`, public_id: `${id}-public`, project_id: id, account_id: keeperAdmin.id, type: 'personal', name: 'old', secret_hash: 'x', role_scoped: 1, created_at: now, expires_at: now + 86_400_000, last_used_at: null, revoked_at: null, revoked_by: null, revoked_reason: null }).execute()
			await db.db.insertInto('project_token_roles').values({ token_id: `${id}-token`, role_id: `${id}-role` }).execute()
			await db.db.insertInto('project_token_permissions').values({ token_id: `${id}-token`, permission: 'project.admin' }).execute()
			await db.db.insertInto('audit_log').values({ id: `${id}-log`, occurred_at: now, scope: 'project', project_id: id, actor_kind: 'system', actor_account_id: null, actor_label: null, action: 'project.state_changed', target_kind: null, target_id: null, details: null }).execute()
			await migrateToLatest(db, PLATFORM_MIGRATIONS)
			const after = new ProjectService({ db: db.db, policy: ADMINS_ONLY })
			expect(await after.projectState(id)).toBeUndefined()
			expect(await db.db.selectFrom('project_roles').selectAll().where('project_id', '=', id).execute()).toEqual([])
			expect(await db.db.selectFrom('project_role_permissions').selectAll().where('role_id', '=', `${id}-role`).execute()).toEqual([])
			expect(await db.db.selectFrom('project_members').selectAll().where('project_id', '=', id).execute()).toEqual([])
			expect(await db.db.selectFrom('project_tokens').selectAll().where('project_id', '=', id).execute()).toEqual([])
			expect(await db.db.selectFrom('project_token_roles').selectAll().where('token_id', '=', `${id}-token`).execute()).toEqual([])
			expect(await db.db.selectFrom('project_token_permissions').selectAll().where('token_id', '=', `${id}-token`).execute()).toEqual([])
			expect(await db.db.selectFrom('audit_log').selectAll().where('project_id', '=', id).execute()).toEqual([])
			expect(await after.findProject(kept.project.id)).toMatchObject({ slug: 'kept', phase: 'setup' })
		}
		finally {
			await scratch.dispose()
		}
	})

	it('serializes concurrent changes, so two administrators removing each other leave one (22 §1.1)', async () => {
		const first = await account({ admin: true })
		const second = await account()
		const { project } = await projects.createProject({ name: 'Race', slug: slug() }, first.actor)
		await projects.addMember(project.slug, { accountId: second.id, roleIds: [await roleId(project.slug, '專案管理')] }, first.actor)
		// PostgreSQL 用兩條連線（專案那一列的列鎖讓交易依序執行）。SQLite 在不同程序之間靠 `BEGIN IMMEDIATE` 依序寫入；
		// 同一個程序裡 `node:sqlite` 是同步的，兩條連線會互相卡到 busy timeout，所以這裡用同一條連線（伺服器也只開一條）。
		const connection = async () => kind === 'postgres' ? (await target.open()).db : database.db
		const one = new ProjectService({ db: await connection(), policy: ADMINS_ONLY })
		const two = new ProjectService({ db: await connection(), policy: ADMINS_ONLY })
		const outcomes = await Promise.allSettled([
			one.removeMember(project.slug, second.id, first.actor),
			two.removeMember(project.slug, first.id, second.actor),
		])
		expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(1)
		const failure = outcomes.find(outcome => outcome.status === 'rejected') as PromiseRejectedResult
		// 輸的那一方：被對方先移出（不是成員了：一般帳號 404，平台管理員是權限的拒絕），或成了最後一位。
		expect(['project.not_found', 'auth.scope_denied', 'project.last_admin']).toContain(code(failure.reason))
		const remaining = (await projects.listMembers(project.slug, CLI)).filter(member => member.permissions.includes('project.admin'))
		expect(remaining).toHaveLength(1)
	})
})
