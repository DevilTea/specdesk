import type { Kysely, Transaction } from 'kysely'

import { generateUuidV7 } from '../../domain/uuid-v7'
import { diagnostics } from '../../logging/diagnostics'
import { queryAudit, recordAudit, type AuditActor, type AuditDetails, type AuditEvent, type AuditEventInput, type AuditPage, type AuditQuery } from '../accounts/audit'
import { isUniqueViolation } from '../accounts/service'
import { deleteMemberApprovals } from '../change-sets/approval-rows'
import type { PlatformPolicy } from '../config'
import type { PlatformSchema } from '../database/schema'
import {
	CREATOR_DEFAULT_TEMPLATES,
	inPermissionOrder,
	isProjectPermissionKey,
	PROJECT_ADMIN_KEY,
	ROLE_TEMPLATES,
	roleTemplate,
	unionOfPermissions,
	type ProjectPermissionKey,
	type RoleTemplateId,
} from './permissions'
import { revokeTokens } from './token-revocation'
import { assertProjectAllows, isProjectPhase, projectStateNames, type ProjectOperation, type ProjectPhase, type ProjectStateFlags, type ProjectStateName } from './state'

/**
 * 專案、成員和職責（29 §1、§2、§6–§8，22 §1.1；D117、D122、D130、D131、D136、D181、D185、D187）。伺服器和
 * CLI（D193）共用這一份規則：伺服器透過 `src/server/platform-projects.ts` 取得共用的實例，CLI 直接對平台資料庫
 * 建立一個。
 *
 * - **專案**：UUIDv7 的 ID、slug（端點用，建立後不能改）、名稱、狀態（`state.ts`）。建立依 29 §6 和平台設定的
 *   `policy.projectCreators`（D192：預設只有平台管理員）。建立時每個平台範本複製成一個職責，建立者預設得到
 *   「專案管理」和「專案設定」（D131），也可以改成指派給別人。
 * - **成員**：帳號屬於平台，成員關係屬於專案。帳號停用時成員關係失效、恢復後回來（29 §2）：資料不動，查詢時排除
 *   停用中的帳號，所以別的程序（CLI）停用帳號也一樣生效。所有成員都能讀取、留言、resolve 自己開的留言串（D122），
 *   這些不是權限 key。
 * - **職責**：一組權限 key 加上撰寫指引；成員可以有多個職責，實際權限是聯集。
 * - **至少一位專案管理**（22 §1.1）：「專案管理」指擁有 `project.admin` 的成員（不論透過哪個職責）。會讓專案從
 *   「有啟用中的專案管理」變成「沒有」的成員、職責變更一律拒絕（`project.last_admin`）；停用帳號造成的照樣允許，
 *   專案標成「沒有人管理」（D187，{@link ProjectView.unmanaged}，從資料推導）。
 * - **平台管理員**不會自動看到專案內容（29 §2）：不是成員就沒有任何專案權限，但可以把自己或別人加成專案管理
 *   （{@link ProjectService.assignProjectAdmin}，記進平台 audit log）、封存、解除封存和刪除專案。
 * - **CLI**（主機上的操作者，D193）和平台管理員一樣能建立專案、指派專案管理；也能管理成員和職責，用來補救
 *   （和 P0-05 的 CLI 能補救帳號一樣）。動作都記進 audit log，身分是作業系統的使用者。
 * - **封存和刪除**：這裡只做資料庫的部分（權限、狀態、audit log）；D185 的順序、`registry.unload` 和刪除資料目錄
 *   由伺服器的 `src/server/projects/lifecycle.ts` 負責，CLI 不提供（它們需要伺服器的 merge 佇列和 runtime）。
 *
 * 改變資料的動作在一個交易裡：先鎖住專案那一列（PostgreSQL 的列鎖；SQLite 的 `BEGIN IMMEDIATE` 本來就讓寫入
 * 依序執行），所以同一個專案的成員、職責變更依序進行，「最後一位專案管理」的檢查不會被並行的請求繞過。
 */

/** slug：小寫英數字和 `-`，開頭和結尾是英數字，1 到 40 個字元。用在端點路徑（`/projects/<slug>/mcp`，29 §1）。 */
export const PROJECT_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/u
export const PROJECT_NAME_MAX_LENGTH = 100
export const ROLE_NAME_MAX_LENGTH = 50
export const ROLE_GUIDANCE_MAX_LENGTH = 4000

export type ProjectErrorCode
	= | 'project.invalid_slug'
		| 'project.slug_taken'
		| 'project.invalid_name'
		| 'project.not_found'
		| 'project.creation_not_allowed'
		| 'project.no_admin'
		| 'project.last_admin'
		| 'project.member_not_found'
		| 'project.member_exists'
		| 'project.role_not_found'
		| 'project.invalid_role'
		| 'project.role_name_taken'
		| 'project.unknown_permission'
		| 'project.name_mismatch'
		| 'project.invalid_transition'
		| 'project.account_not_found'
		| 'project.account_deactivated'
		| 'project.no_admin_role'
		| 'project.not_configured'
		| 'project.uninitialized'
		| 'project.credentials_invalid'
		| 'project.archived'
		| 'project.not_archived'
		| 'platform.admin_required'
		| 'auth.scope_denied'

/** 錯誤代碼對應的 HTTP 狀態碼（沒有列出的是 400）。 */
export const PROJECT_ERROR_HTTP_STATUS: Readonly<Partial<Record<ProjectErrorCode, number>>> = {
	'project.slug_taken': 409,
	'project.not_found': 404,
	'project.creation_not_allowed': 403,
	'project.last_admin': 409,
	'project.member_not_found': 404,
	'project.member_exists': 409,
	'project.role_not_found': 404,
	'project.role_name_taken': 409,
	'project.name_mismatch': 400,
	'project.invalid_transition': 409,
	'project.account_not_found': 404,
	'project.account_deactivated': 409,
	'project.no_admin_role': 409,
	'project.not_configured': 409,
	'project.uninitialized': 409,
	'project.credentials_invalid': 409,
	'project.archived': 409,
	'project.not_archived': 409,
	'platform.admin_required': 403,
	'auth.scope_denied': 403,
}

export class ProjectError extends Error {
	readonly code: ProjectErrorCode
	/** `auth.scope_denied` 時缺少的權限 key。 */
	readonly requiredKeys: readonly string[]

	constructor(code: ProjectErrorCode, message: string, options: Readonly<{ requiredKeys?: readonly string[] }> = {}) {
		super(message)
		this.name = 'ProjectError'
		this.code = code
		this.requiredKeys = options.requiredKeys ?? []
	}
}

/** 誰在操作（audit log 的身分）。設定連結那種匿名身分不能操作專案。 */
export type ProjectActor = Exclude<AuditActor, Readonly<{ kind: 'anonymous' }>>

export type ProjectView = Readonly<{
	id: string
	slug: string
	name: string
	phase: ProjectPhase
	/** 29 §8 的狀態（`projectStateNames`）。 */
	states: readonly ProjectStateName[]
	archived: boolean
	credentialsFailed: boolean
	archivedAt: string | null
	createdAt: string
	/** 沒有任何啟用中的成員擁有 `project.admin`（D187），提示平台管理員處理。 */
	unmanaged: boolean
}>

export type RoleView = Readonly<{
	id: string
	name: string
	guidance: string
	template: RoleTemplateId | null
	permissions: readonly ProjectPermissionKey[]
}>

export type MemberView = Readonly<{
	accountId: string
	username: string
	displayName: string
	/** 帳號啟用中；停用時成員關係失效，`permissions` 是空的。 */
	active: boolean
	roleIds: readonly string[]
	/** 實際權限：職責的聯集；帳號停用時是空的。 */
	permissions: readonly ProjectPermissionKey[]
	joinedAt: string
}>

/** 帳號在專案裡實際的成員資格（帳號啟用中、專案沒有被刪除才有）。 */
export type Membership = Readonly<{
	projectId: string
	accountId: string
	roleIds: readonly string[]
	permissions: readonly ProjectPermissionKey[]
}>

/** 平台管理員看到的專案清單的一項：專案本身，加上現在的專案管理（不含任何規格內容，29 §2）。 */
export type PlatformProjectView = ProjectView & Readonly<{
	admins: readonly Readonly<{ accountId: string; username: string; displayName: string; active: boolean }>[]
	memberCount: number
	/** 刪除進行中（`states` 是 `deleted`）：端點已經消失，平台管理員可以再刪一次。 */
	deleting: boolean
}>

/**
 * 停用帳號之前 Workbench 要列出的影響（22 §1.2〔推得：D85、D123〕、29 §2、D187）：這個帳號在各專案還有效的 token（名稱、類型、
 * 到期日和專案，沒有 token 字串），以及停用之後會變成「沒有人管理」的專案（他是那裡唯一啟用中的專案管理）。
 */
export type DeactivationImpact = Readonly<{
	tokens: readonly Readonly<{ id: string; name: string; type: string; expiresAt: string; project: Readonly<{ id: string; slug: string; name: string }> }>[]
	unmanagedProjects: readonly Readonly<{ id: string; slug: string; name: string }>[]
}>

/** 被這個程序改變的專案（伺服器重新檢查開著的事件串流用）。 */
export type ProjectChange = Readonly<{ projectId: string; kind: 'created' | 'members' | 'roles' | 'state' | 'deleted' }>

export type ProjectServiceOptions = Readonly<{
	db: Kysely<PlatformSchema>
	/** 平台設定的政策（D192）：誰能建立專案。 */
	policy: Pick<PlatformPolicy, 'projectCreators'>
	now?: () => number
}>

type ProjectRow = Readonly<{
	id: string
	slug: string
	name: string
	phase: string
	archived_at: number | null
	credentials_failed_at: number | null
	deleting_at: number | null
	created_by: string | null
	created_at: number
	updated_at: number
}>

type Executor = Kysely<PlatformSchema>

/**
 * join 查詢裡的欄位（別名：`m` 成員、`mr` 成員的職責、`a` 帳號、`p` 權限或專案）。寫成常數，免得
 * `tests/workbench-i18n-guard.test.ts` 把當作第一個參數的欄位名稱當成診斷碼。
 */
const MEMBER_PROJECT = 'm.project_id' as const
const MEMBER_ACCOUNT = 'm.account_id' as const
const ROLE_HOLDER_PROJECT = 'mr.project_id' as const
const ROLE_HOLDER_ACCOUNT = 'mr.account_id' as const
const ACCOUNT_DEACTIVATED = 'a.deactivated_at' as const
const PERMISSION = 'p.permission' as const
const PROJECT_DELETING = 'p.deleting_at' as const
const TOKEN_ACCOUNT = 't.account_id' as const
const TOKEN_REVOKED = 't.revoked_at' as const
const TOKEN_EXPIRES = 't.expires_at' as const
const ROLE_PERMISSION = 'rp.permission' as const

const iso = (ms: number | null) => ms === null ? null : new Date(Number(ms)).toISOString()

/**
 * 專案 ID 的樣子（UUIDv7）。slug 不能長這樣，ID 和 slug 才不會互相混淆（很多地方接受「ID 或 slug」）。
 */
const PROJECT_ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

export function normalizeSlug(raw: unknown): string {
	const slug = typeof raw === 'string' ? raw.trim() : ''
	if (!PROJECT_SLUG_PATTERN.test(slug))
		throw new ProjectError('project.invalid_slug', `The slug ${JSON.stringify(raw)} must be 1 to 40 lowercase letters, digits and "-", starting and ending with a letter or digit.`)
	if (PROJECT_ID_SHAPE.test(slug))
		throw new ProjectError('project.invalid_slug', `The slug ${JSON.stringify(raw)} has the form of a project ID; choose another one.`)
	return slug
}

function oneLine(raw: unknown, max: number, code: ProjectErrorCode, what: string): string {
	const value = typeof raw === 'string' ? raw.trim().normalize('NFC') : ''
	if (value === '' || [...value].length > max || /\p{Cc}/u.test(value))
		throw new ProjectError(code, `${what} is one line of 1 to ${max} characters.`)
	return value
}

export function normalizeProjectName(raw: unknown): string {
	return oneLine(raw, PROJECT_NAME_MAX_LENGTH, 'project.invalid_name', 'A project name')
}

function normalizeRoleName(raw: unknown): string {
	return oneLine(raw, ROLE_NAME_MAX_LENGTH, 'project.invalid_role', 'A role name')
}

function normalizeGuidance(raw: unknown): string {
	if (raw === undefined || raw === null) return ''
	if (typeof raw !== 'string' || raw.length > ROLE_GUIDANCE_MAX_LENGTH || raw.includes('\u0000'))
		throw new ProjectError('project.invalid_role', `Role guidance is text of at most ${ROLE_GUIDANCE_MAX_LENGTH} characters.`)
	return raw.trim()
}

function normalizePermissions(raw: unknown): ProjectPermissionKey[] {
	if (!Array.isArray(raw)) throw new ProjectError('project.invalid_role', 'A role\'s permissions are a list of permission keys.')
	const unknown = raw.filter(key => !isProjectPermissionKey(key))
	if (unknown.length > 0)
		throw new ProjectError('project.unknown_permission', `Unknown permission key${unknown.length > 1 ? 's' : ''}: ${unknown.map(key => JSON.stringify(key)).join(', ')}. Keys are <category>.<write|approve|finalize> or changeset.merge, branch.merge, branch.create, release.tag, handoff.deliver, project.admin.`)
	return inPermissionOrder(raw as string[])
}

function flagsOf(row: ProjectRow): ProjectStateFlags {
	if (!isProjectPhase(row.phase)) throw new Error(`The project ${row.id} has an unknown phase ${JSON.stringify(row.phase)}.`)
	return { phase: row.phase, archived: row.archived_at !== null, credentialsFailed: row.credentials_failed_at !== null, deleted: row.deleting_at !== null }
}

/** 不是成員的人看到的樣子：和專案不存在一樣（不能探測 slug）。 */
function notFound(): ProjectError {
	return new ProjectError('project.not_found', NOT_FOUND_MESSAGE)
}

const NOT_FOUND_MESSAGE = 'No such project, or you are not a member of it.'

function actorAccountId(actor: ProjectActor): string | undefined {
	return actor.kind === 'account' ? actor.accountId : undefined
}

export class ProjectService {
	readonly #db: Kysely<PlatformSchema>
	readonly #policy: ProjectServiceOptions['policy']
	readonly #now: () => number
	readonly #listeners = new Set<(change: ProjectChange) => void>()

	constructor(options: ProjectServiceOptions) {
		this.#db = options.db
		this.#policy = options.policy
		this.#now = options.now ?? Date.now
	}

	/** 專案被這個程序改變時呼叫 `listener`。 */
	onChange(listener: (change: ProjectChange) => void): () => void {
		this.#listeners.add(listener)
		return () => { this.#listeners.delete(listener) }
	}

	#emit(change: ProjectChange): void {
		for (const listener of [...this.#listeners]) {
			try { listener(change) }
			catch (error) { diagnostics.error(`specdesk: a project change listener failed: ${error instanceof Error ? error.message : String(error)}`) }
		}
	}

	#transaction<T>(run: (trx: Transaction<PlatformSchema>) => Promise<T>): Promise<T> {
		return this.#db.transaction().execute(run)
	}

	// ---- 讀取 ----

	async #findRow(executor: Executor, idOrSlug: string): Promise<ProjectRow | undefined> {
		if (typeof idOrSlug !== 'string' || idOrSlug === '') return undefined
		return executor.selectFrom('projects').selectAll().where(eb => eb.or([eb('id', '=', idOrSlug), eb('slug', '=', idOrSlug)])).executeTakeFirst()
	}

	/** 專案那一列；不存在或刪除進行中時丟出 `project.not_found`（端點已經消失）。 */
	async #row(executor: Executor, idOrSlug: string): Promise<ProjectRow> {
		const row = await this.#findRow(executor, idOrSlug)
		if (!row || row.deleting_at !== null) throw notFound()
		return row
	}

	/** 在交易裡先鎖住專案那一列再讀（`AccountService` 的 `#lockedRow` 同一種做法）。 */
	async #lockedRow(trx: Executor, idOrSlug: string): Promise<ProjectRow> {
		const row = await this.#row(trx, idOrSlug)
		await trx.updateTable('projects').set(eb => ({ updated_at: eb.ref('updated_at') })).where('id', '=', row.id).execute()
		return this.#row(trx, row.id)
	}

	/** 有啟用中的專案管理的專案 ID（`projectIds` 沒給時是全部）。 */
	async #managedProjectIds(executor: Executor, projectIds?: readonly string[]): Promise<Set<string>> {
		if (projectIds !== undefined && projectIds.length === 0) return new Set()
		let query = executor.selectFrom('project_members as m')
			.innerJoin('accounts as a', 'a.id', 'm.account_id')
			.innerJoin('project_member_roles as mr', join => join.onRef(ROLE_HOLDER_PROJECT, '=', 'm.project_id').onRef(ROLE_HOLDER_ACCOUNT, '=', 'm.account_id'))
			.innerJoin('project_role_permissions as p', 'p.role_id', 'mr.role_id')
			.select('m.project_id')
			.distinct()
			.where(ACCOUNT_DEACTIVATED, 'is', null)
			.where(PERMISSION, '=', PROJECT_ADMIN_KEY)
		if (projectIds !== undefined) query = query.where(MEMBER_PROJECT, 'in', [...projectIds])
		return new Set((await query.execute()).map(row => row.project_id))
	}

	/** 專案裡啟用中、擁有 `project.admin` 的成員人數。 */
	async #activeAdminCount(executor: Executor, projectId: string): Promise<number> {
		const row = await executor.selectFrom('project_members as m')
			.innerJoin('accounts as a', 'a.id', 'm.account_id')
			.innerJoin('project_member_roles as mr', join => join.onRef(ROLE_HOLDER_PROJECT, '=', 'm.project_id').onRef(ROLE_HOLDER_ACCOUNT, '=', 'm.account_id'))
			.innerJoin('project_role_permissions as p', 'p.role_id', 'mr.role_id')
			.select(eb => eb.fn.count<number>('m.account_id').distinct().as('admins'))
			.where(MEMBER_PROJECT, '=', projectId)
			.where(ACCOUNT_DEACTIVATED, 'is', null)
			.where(PERMISSION, '=', PROJECT_ADMIN_KEY)
			.executeTakeFirst()
		return Number(row?.admins ?? 0)
	}

	#view(row: ProjectRow, managed: boolean): ProjectView {
		const flags = flagsOf(row)
		return Object.freeze({
			id: row.id,
			slug: row.slug,
			name: row.name,
			phase: flags.phase,
			states: projectStateNames(flags),
			archived: flags.archived,
			credentialsFailed: flags.credentialsFailed,
			archivedAt: iso(row.archived_at),
			createdAt: iso(row.created_at)!,
			unmanaged: !managed,
		})
	}

	async #viewOf(executor: Executor, row: ProjectRow): Promise<ProjectView> {
		return this.#view(row, (await this.#activeAdminCount(executor, row.id)) > 0)
	}

	/** 專案（ID 或 slug）；不存在或已刪除時回傳 undefined。不檢查權限：給伺服器內部和已經授權的呼叫端用。 */
	async findProject(idOrSlug: string): Promise<ProjectView | undefined> {
		const row = await this.#findRow(this.#db, idOrSlug)
		if (!row || row.deleting_at !== null) return undefined
		return this.#viewOf(this.#db, row)
	}

	/** ID 或 slug 對應的專案 ID，刪除進行中的也算；不存在時回傳 undefined。 */
	async resolveProjectId(idOrSlug: string): Promise<string | undefined> {
		return (await this.#findRow(this.#db, idOrSlug))?.id
	}

	/** 專案目前的狀態；不存在時回傳 undefined，刪除進行中時 `deleted` 是 true。 */
	async projectState(idOrSlug: string): Promise<ProjectStateFlags | undefined> {
		const row = await this.#findRow(this.#db, idOrSlug)
		return row ? flagsOf(row) : undefined
	}

	/**
	 * 帳號在專案裡的成員資格：帳號啟用中、專案存在而且沒有被刪除才有，否則回傳 undefined。權限每次都讀資料庫
	 * （22 §1.2：每次請求重新計算）。
	 */
	async membership(idOrSlug: string, accountId: string): Promise<Membership | undefined> {
		const row = await this.#findRow(this.#db, idOrSlug)
		if (!row || row.deleting_at !== null) return undefined
		return this.#membership(this.#db, row.id, accountId)
	}

	async #membership(executor: Executor, projectId: string, accountId: string): Promise<Membership | undefined> {
		const member = await executor.selectFrom('project_members as m')
			.innerJoin('accounts as a', 'a.id', 'm.account_id')
			.select('m.account_id')
			.where(MEMBER_PROJECT, '=', projectId)
			.where(MEMBER_ACCOUNT, '=', accountId)
			.where(ACCOUNT_DEACTIVATED, 'is', null)
			.executeTakeFirst()
		if (!member) return undefined
		const roles = await this.#rolesOfMember(executor, projectId, accountId)
		return Object.freeze({ projectId, accountId, roleIds: roles.map(role => role.id), permissions: unionOfPermissions(roles) })
	}

	async #rolesOfMember(executor: Executor, projectId: string, accountId: string): Promise<RoleView[]> {
		const ids = (await executor.selectFrom('project_member_roles').select('role_id').where('project_id', '=', projectId).where('account_id', '=', accountId).execute()).map(row => row.role_id)
		return (await this.#roles(executor, projectId)).filter(role => ids.includes(role.id))
	}

	/** 專案裡啟用中的成員（帳號 ID）；給伺服器同步檢查開著的事件串流用。專案不存在時是空的。 */
	async activeMemberAccountIds(idOrSlug: string): Promise<ReadonlySet<string>> {
		const row = await this.#findRow(this.#db, idOrSlug)
		if (!row || row.deleting_at !== null) return new Set()
		const rows = await this.#db.selectFrom('project_members as m')
			.innerJoin('accounts as a', 'a.id', 'm.account_id')
			.select('m.account_id')
			.where(MEMBER_PROJECT, '=', row.id)
			.where(ACCOUNT_DEACTIVATED, 'is', null)
			.execute()
		return new Set(rows.map(item => item.account_id))
	}

	/**
	 * 點亮這個權限的職責（ID，依建立的順序）；給伺服器內部用（P1-14 自動 mention 有定案權限的職責，27 §3.1）。專案不存在時是空的。
	 */
	async rolesWithPermission(projectId: string, key: string): Promise<readonly string[]> {
		return (await this.#roles(this.#db, projectId)).filter(role => (role.permissions as readonly string[]).includes(key)).map(role => role.id)
	}

	/**
	 * `keys` 裡有啟用中的成員擁有的那些權限（經由職責；token 不算，它不是成員）。給伺服器內部用（P1-14：受影響的分類要有成員擁有
	 * 定案權限，D149）。
	 */
	async keysHeldByMembers(projectId: string, keys: readonly string[]): Promise<ReadonlySet<string>> {
		if (keys.length === 0) return new Set()
		const rows = await this.#db.selectFrom('project_members as m')
			.innerJoin('accounts as a', 'a.id', 'm.account_id')
			.innerJoin('project_member_roles as mr', join => join.onRef(ROLE_HOLDER_PROJECT, '=', 'm.project_id').onRef(ROLE_HOLDER_ACCOUNT, '=', 'm.account_id'))
			.innerJoin('project_role_permissions as rp', 'rp.role_id', 'mr.role_id')
			.select(ROLE_PERMISSION)
			.distinct()
			.where(MEMBER_PROJECT, '=', projectId)
			.where(ACCOUNT_DEACTIVATED, 'is', null)
			.where(ROLE_PERMISSION, 'in', [...keys])
			.execute()
		return new Set(rows.map(row => row.permission))
	}

	/** 這個帳號是成員的專案（帳號停用時是空的）。 */
	async listProjectsForAccount(accountId: string): Promise<readonly ProjectView[]> {
		const rows = await this.#db.selectFrom('projects as p')
			.innerJoin('project_members as m', 'm.project_id', 'p.id')
			.innerJoin('accounts as a', 'a.id', 'm.account_id')
			.selectAll('p')
			.where(MEMBER_ACCOUNT, '=', accountId)
			.where(ACCOUNT_DEACTIVATED, 'is', null)
			.where(PROJECT_DELETING, 'is', null)
			.orderBy('p.created_at').orderBy('p.id')
			.execute()
		const managed = await this.#managedProjectIds(this.#db, rows.map(row => row.id))
		return rows.map(row => this.#view(row, managed.has(row.id)))
	}

	/**
	 * 停用 `accountId` 會影響什麼（{@link DeactivationImpact}）：只給平台管理員（和 CLI），只讀。刪除進行中的專案不算（它的
	 * token 本來就不能用）。帳號已經停用時兩份清單都是空的：停用時 token 已經撤銷，成員關係也已經失效。
	 */
	async deactivationImpact(accountId: string, actor: ProjectActor): Promise<DeactivationImpact> {
		await this.#requirePlatformAdmin(this.#db, actor)
		const account = await this.#db.selectFrom('accounts').select(['id', 'deactivated_at']).where('id', '=', accountId).executeTakeFirst()
		if (!account || account.deactivated_at !== null) return { tokens: [], unmanagedProjects: [] }
		const now = this.#now()
		const tokens = await this.#db.selectFrom('project_tokens as t')
			.innerJoin('projects as p', 'p.id', 't.project_id')
			.select(['t.id', 't.name', 't.type', 't.expires_at', 'p.id as project_id', 'p.slug', 'p.name as project_name'])
			.where(TOKEN_ACCOUNT, '=', accountId)
			.where(TOKEN_REVOKED, 'is', null)
			.where(TOKEN_EXPIRES, '>', now)
			.where(PROJECT_DELETING, 'is', null)
			.orderBy('p.slug').orderBy('t.created_at').orderBy('t.id')
			.execute()
		const administered = await this.#db.selectFrom('project_members as m')
			.innerJoin('projects as p', 'p.id', 'm.project_id')
			.innerJoin('project_member_roles as mr', join => join.onRef(ROLE_HOLDER_PROJECT, '=', 'm.project_id').onRef(ROLE_HOLDER_ACCOUNT, '=', 'm.account_id'))
			.innerJoin('project_role_permissions as rp', 'rp.role_id', 'mr.role_id')
			.select(['p.id', 'p.slug', 'p.name'])
			.distinct()
			.where(MEMBER_ACCOUNT, '=', accountId)
			.where(ROLE_PERMISSION, '=', PROJECT_ADMIN_KEY)
			.where(PROJECT_DELETING, 'is', null)
			.orderBy('p.slug')
			.execute()
		const unmanagedProjects = []
		for (const project of administered) {
			if (await this.#activeAdminCount(this.#db, project.id) === 1) unmanagedProjects.push(Object.freeze({ id: project.id, slug: project.slug, name: project.name }))
		}
		return Object.freeze({
			tokens: tokens.map(row => Object.freeze({ id: row.id, name: row.name, type: row.type, expiresAt: new Date(Number(row.expires_at)).toISOString(), project: Object.freeze({ id: row.project_id, slug: row.slug, name: row.project_name }) })),
			unmanagedProjects,
		})
	}

	/** 全部的專案（平台管理員和 CLI）：狀態、是不是沒有人管理、現在的專案管理和成員人數，不含任何規格內容。 */
	async listAllProjects(actor: ProjectActor): Promise<readonly PlatformProjectView[]> {
		await this.#requirePlatformAdmin(this.#db, actor)
		// 刪除進行中的專案也列出來（`deleting: true`），平台管理員才看得到卡住的刪除、可以重試。
		const rows = await this.#db.selectFrom('projects').selectAll().orderBy('created_at').orderBy('id').execute()
		const managed = await this.#managedProjectIds(this.#db)
		const admins = await this.#db.selectFrom('project_members as m')
			.innerJoin('accounts as a', 'a.id', 'm.account_id')
			.innerJoin('project_member_roles as mr', join => join.onRef(ROLE_HOLDER_PROJECT, '=', 'm.project_id').onRef(ROLE_HOLDER_ACCOUNT, '=', 'm.account_id'))
			.innerJoin('project_role_permissions as p', 'p.role_id', 'mr.role_id')
			.select(['m.project_id', 'a.id', 'a.username', 'a.display_name', 'a.deactivated_at'])
			.distinct()
			.where(PERMISSION, '=', PROJECT_ADMIN_KEY)
			.orderBy('a.username')
			.execute()
		const counts = await this.#db.selectFrom('project_members as m')
			.innerJoin('accounts as a', 'a.id', 'm.account_id')
			.select(['m.project_id', eb => eb.fn.count<number>('m.account_id').as('members')])
			.where(ACCOUNT_DEACTIVATED, 'is', null)
			.groupBy('m.project_id')
			.execute()
		const memberCount = new Map(counts.map(row => [row.project_id, Number(row.members)]))
		return rows.map(row => Object.freeze({
			...this.#view(row, managed.has(row.id)),
			admins: admins.filter(admin => admin.project_id === row.id).map(admin => Object.freeze({ accountId: admin.id, username: admin.username, displayName: admin.display_name, active: admin.deactivated_at === null })),
			memberCount: memberCount.get(row.id) ?? 0,
			deleting: row.deleting_at !== null,
		}))
	}

	/** 專案的詳細資料：成員（自己的成員資格）或平台管理員、CLI 才看得到。 */
	async getProject(idOrSlug: string, actor: ProjectActor): Promise<Readonly<{ project: ProjectView; membership: Membership | null }>> {
		const row = await this.#row(this.#db, idOrSlug)
		const membership = await this.#requireReader(this.#db, row.id, actor)
		return { project: await this.#viewOf(this.#db, row), membership: membership ?? null }
	}

	// ---- 權限 ----

	async #isActiveAdmin(executor: Executor, accountId: string): Promise<boolean> {
		const row = await executor.selectFrom('accounts').select(['is_admin', 'deactivated_at']).where('id', '=', accountId).executeTakeFirst()
		return row !== undefined && Number(row.is_admin) === 1 && row.deactivated_at === null
	}

	/** 操作的人是不是啟用中的平台管理員；透過專案 token 操作時一律不是。給其他服務判斷平台管理員的例外（例如D292 的標記刪除）。 */
	async actorIsPlatformAdmin(actor: ProjectActor): Promise<boolean> {
		return this.#actorIsPlatformAdmin(this.#db, actor)
	}

	/** 操作的人是不是啟用中的平台管理員；透過專案 token 操作時一律不是（token 只屬於一個專案，不帶平台的身分）。 */
	async #actorIsPlatformAdmin(executor: Executor, actor: ProjectActor): Promise<boolean> {
		return actor.kind === 'account' && !actor.via && await this.#isActiveAdmin(executor, actor.accountId)
	}

	/**
	 * 操作的人在專案裡的成員資格（P0-07）：透過專案 token 操作時，權限是 token 這次請求有效的權限（已經和成員資格取過
	 * 交集，22 §1.2 的〔推得：D123〕），而且 token 一定要屬於這個專案。
	 */
	async #actorMembership(executor: Executor, projectId: string, actor: ProjectActor): Promise<Membership | undefined> {
		if (actor.kind !== 'account') return undefined
		const membership = await this.#membership(executor, projectId, actor.accountId)
		if (!membership || !actor.via) return membership
		if (actor.via.projectId !== projectId) return undefined
		const allowed = new Set(actor.via.permissions)
		return Object.freeze({ ...membership, permissions: membership.permissions.filter(key => allowed.has(key)) })
	}

	async #requirePlatformAdmin(executor: Executor, actor: ProjectActor): Promise<void> {
		if (actorAccountId(actor) === undefined) return
		if (!await this.#actorIsPlatformAdmin(executor, actor)) throw new ProjectError('platform.admin_required', 'Only a platform administrator can do this.')
	}

	/**
	 * 專案管理（`project.admin`）；CLI 不檢查。不是成員、也不是平台管理員的人得到 `project.not_found`，不能拿這些
	 * 路由探測專案是否存在；平台管理員本來就看得到專案清單，得到權限的拒絕。
	 */
	async #requireProjectAdmin(executor: Executor, projectId: string, actor: ProjectActor, message = 'Managing a project\'s members and roles requires the permission key `project.admin` in that project.'): Promise<void> {
		if (actorAccountId(actor) === undefined) return
		const membership = await this.#actorMembership(executor, projectId, actor)
		if (!membership && !await this.#actorIsPlatformAdmin(executor, actor)) throw notFound()
		if (!membership?.permissions.includes(PROJECT_ADMIN_KEY))
			throw new ProjectError('auth.scope_denied', message, { requiredKeys: [PROJECT_ADMIN_KEY] })
	}

	/** 專案管理或平台管理員（封存、解除封存，29 §7）。 */
	async #requireProjectOrPlatformAdmin(executor: Executor, projectId: string, actor: ProjectActor): Promise<void> {
		if (actorAccountId(actor) === undefined || await this.#actorIsPlatformAdmin(executor, actor)) return
		const membership = await this.#actorMembership(executor, projectId, actor)
		if (!membership) throw notFound()
		if (!membership.permissions.includes(PROJECT_ADMIN_KEY))
			throw new ProjectError('auth.scope_denied', 'Archiving or unarchiving a project requires the permission key `project.admin` in that project, or a platform administrator.', { requiredKeys: [PROJECT_ADMIN_KEY] })
	}

	/** 讀取專案的成員和職責：成員、平台管理員或 CLI；其他人得到 `project.not_found`。回傳讀者自己的成員資格。 */
	async #requireReader(executor: Executor, projectId: string, actor: ProjectActor): Promise<Membership | undefined> {
		if (actorAccountId(actor) === undefined) return undefined
		const membership = await this.#actorMembership(executor, projectId, actor)
		if (membership) return membership
		if (await this.#actorIsPlatformAdmin(executor, actor)) return undefined
		throw notFound()
	}

	/**
	 * 改變成員或職責的共同流程：鎖住專案、檢查權限和狀態、執行、確認沒有讓專案失去最後一位啟用中的專案管理
	 * （22 §1.1），全部在同一個交易裡。
	 */
	async #mutate<T>(
		idOrSlug: string,
		actor: ProjectActor,
		options: Readonly<{ operation: ProjectOperation; authorize: (trx: Executor, project: ProjectRow) => Promise<void>; change: ProjectChange['kind'] }>,
		run: (trx: Executor, project: ProjectRow, now: number) => Promise<T>,
	): Promise<T> {
		let projectId = ''
		const result = await this.#transaction(async (trx) => {
			const project = await this.#lockedRow(trx, idOrSlug)
			projectId = project.id
			await options.authorize(trx, project)
			assertProjectAllows(flagsOf(project), options.operation)
			const before = await this.#activeAdminCount(trx, project.id)
			const now = this.#now()
			const value = await run(trx, project, now)
			if (before > 0 && await this.#activeAdminCount(trx, project.id) === 0)
				throw new ProjectError('project.last_admin', 'This would leave the project without an active project administrator (a member holding `project.admin`). Give the role to someone else first.')
			return value
		})
		this.#emit({ projectId, kind: options.change })
		return result
	}

	// ---- 建立專案 ----

	/**
	 * 建立專案（29 §6）：名稱和 slug；每個平台範本複製成一個職責；`assignments` 沒給時，建立者得到「專案管理」和
	 * 「專案設定」（D131）。可以改成指派給別人，但至少要有一位啟用中的成員拿到「專案管理」。新專案在「設定中」，
	 * 等專案的 G0（P0-09）。
	 *
	 * 誰能建立依 `policy.projectCreators`（D192）：`admins` 只有啟用中的平台管理員，`everyone` 是任何啟用中的帳號。
	 * CLI 不受這個政策限制（D193），但一定要指派專案管理。
	 */
	async createProject(
		input: Readonly<{ name: unknown; slug: unknown; assignments?: readonly Readonly<{ accountId: string; templates: readonly string[] }>[] }>,
		actor: ProjectActor,
	): Promise<Readonly<{ project: ProjectView; roles: readonly RoleView[]; members: readonly MemberView[] }>> {
		const name = normalizeProjectName(input.name)
		const slug = normalizeSlug(input.slug)
		// 建立專案是平台層級的動作，專案的 token 不行（token 只屬於一個專案）。
		if (actor.kind === 'account' && actor.via) throw new ProjectError('project.creation_not_allowed', 'A project token cannot create projects; sign in to the Workbench.')
		const creator = actorAccountId(actor)
		const requested = input.assignments ?? (creator !== undefined ? [{ accountId: creator, templates: CREATOR_DEFAULT_TEMPLATES }] : [])
		const assignments = new Map<string, Set<RoleTemplateId>>()
		for (const assignment of requested) {
			const templates = assignments.get(assignment.accountId) ?? new Set<RoleTemplateId>()
			for (const id of assignment.templates) {
				const template = roleTemplate(id)
				if (!template) throw new ProjectError('project.invalid_role', `There is no role template ${JSON.stringify(id)}. Templates: ${ROLE_TEMPLATES.map(item => item.id).join(', ')}.`)
				templates.add(template.id)
			}
			assignments.set(assignment.accountId, templates)
		}
		if (![...assignments.values()].some(templates => templates.has('project-admin')))
			throw new ProjectError('project.no_admin', 'A project needs at least one project administrator: give the 專案管理 role (template project-admin) to an active account.')
		try {
			const outcome = await this.#transaction(async (trx) => {
				if (creator !== undefined) {
					const account = await trx.selectFrom('accounts').select(['is_admin', 'deactivated_at']).where('id', '=', creator).executeTakeFirst()
					if (!account || account.deactivated_at !== null) throw new ProjectError('project.creation_not_allowed', 'Only an active account can create a project.')
					if (this.#policy.projectCreators === 'admins' && Number(account.is_admin) !== 1)
						throw new ProjectError('project.creation_not_allowed', 'Only platform administrators can create projects on this platform (SPECDESK_PROJECT_CREATORS=admins).')
				}
				for (const accountId of assignments.keys()) await this.#assertActiveAccount(trx, accountId)
				if (await this.#findRow(trx, slug)) throw new ProjectError('project.slug_taken', `The slug ${JSON.stringify(slug)} is already used by another project.`)
				const now = this.#now()
				const id = generateUuidV7()
				await trx.insertInto('projects').values({ id, slug, name, phase: 'setup', archived_at: null, credentials_failed_at: null, deleting_at: null, created_by: creator ?? null, created_at: now, updated_at: now }).execute()
				const roleIds = await this.#insertTemplateRoles(trx, id, now)
				for (const [accountId, templates] of assignments) {
					await trx.insertInto('project_members').values({ project_id: id, account_id: accountId, created_at: now }).execute()
					for (const template of templates) await trx.insertInto('project_member_roles').values({ project_id: id, account_id: accountId, role_id: roleIds.get(template)! }).execute()
				}
				const created: AuditEventInput = {
					actor,
					action: 'project.created',
					projectId: id,
					target: { kind: 'project', id },
					details: { slug, name, assignments: [...assignments].map(([accountId, templates]) => `${accountId}:${[...templates].join('+')}`) },
				}
				await recordAudit(trx, created, now)
				// 專案的操作紀錄也從這裡開始（進入「設定中」，29 §8），包括建立時的成員和職責（22 §4）。
				await recordAudit(trx, { ...created, scope: 'project' }, now)
				const row = await this.#row(trx, id)
				return { project: await this.#viewOf(trx, row), roles: await this.#roles(trx, id), members: await this.#members(trx, id) }
			})
			this.#emit({ projectId: outcome.project.id, kind: 'created' })
			return outcome
		}
		catch (error) {
			if (isUniqueViolation(error) && await this.#findRow(this.#db, slug)) throw new ProjectError('project.slug_taken', `The slug ${JSON.stringify(slug)} is already used by another project.`)
			throw error
		}
	}

	async #insertTemplateRoles(trx: Executor, projectId: string, now: number): Promise<Map<RoleTemplateId, string>> {
		const ids = new Map<RoleTemplateId, string>()
		for (const template of ROLE_TEMPLATES) {
			const id = generateUuidV7()
			ids.set(template.id, id)
			await trx.insertInto('project_roles').values({ id, project_id: projectId, name: template.name, guidance: '', template: template.id, created_at: now, updated_at: now }).execute()
			for (const permission of template.permissions) await trx.insertInto('project_role_permissions').values({ role_id: id, permission }).execute()
		}
		return ids
	}

	async #assertActiveAccount(executor: Executor, accountId: string): Promise<Readonly<{ username: string }>> {
		const account = typeof accountId === 'string' ? await executor.selectFrom('accounts').select(['username', 'deactivated_at']).where('id', '=', accountId).executeTakeFirst() : undefined
		if (!account) throw new ProjectError('project.account_not_found', accountId === '' ? 'There is no platform account with that username.' : `No platform account with id ${JSON.stringify(accountId)}.`)
		if (account.deactivated_at !== null) throw new ProjectError('project.account_deactivated', `The account ${account.username} is deactivated; restore it first.`)
		return account
	}

	/**
	 * 專案 G0 的權限和狀態檢查（23 §2 第 5 點、29 §8，P0-09）：有「專案管理」（`project.admin`）的成員才能設定，
	 * CLI 不檢查；狀態要開放 `project.setup`（封存中不能改 G0 設定，D197）。不是成員的人得到 `project.not_found`，
	 * 平台管理員得到權限的拒絕（和成員、職責的管理一樣）。回傳專案目前的樣子。
	 */
	async authorizeSetup(idOrSlug: string, actor: ProjectActor): Promise<ProjectView> {
		const row = await this.#row(this.#db, idOrSlug)
		await this.#requireProjectAdmin(this.#db, row.id, actor, 'Setting up a project\'s repository and Git credentials (G0) requires the permission key `project.admin` in that project.')
		assertProjectAllows(flagsOf(row), 'project.setup')
		return this.#viewOf(this.#db, row)
	}

	// ---- 狀態轉換（29 §8；P0-09、P0-15 呼叫）----

	async #transition(idOrSlug: string, actor: ProjectActor, change: (row: ProjectRow) => Partial<Pick<ProjectRow, 'phase' | 'credentials_failed_at'>> | string, guard?: (trx: Transaction<PlatformSchema>, projectId: string) => Promise<boolean>, details: AuditDetails = {}): Promise<ProjectView | undefined> {
		let projectId = ''
		const view = await this.#transaction(async (trx) => {
			const row = await this.#lockedRow(trx, idOrSlug)
			projectId = row.id
			const fields = change(row)
			if (typeof fields === 'string') throw new ProjectError('project.invalid_transition', fields)
			// 條件寫入：條件不成立時什麼都不改（同一個交易裡，P0-09 的認證失效用它比對連線設定的版本）。
			if (guard && !await guard(trx, row.id)) return undefined
			const now = this.#now()
			await trx.updateTable('projects').set({ ...fields, updated_at: now }).where('id', '=', row.id).execute()
			const next = await this.#row(trx, row.id)
			await recordAudit(trx, { actor, action: 'project.state_changed', scope: 'project', projectId: row.id, target: { kind: 'project', id: row.id }, details: { ...details, from: projectStateNames(flagsOf(row)), to: projectStateNames(flagsOf(next)) } }, now)
			return this.#viewOf(trx, next)
		})
		if (view) this.#emit({ projectId, kind: 'state' })
		return view
	}

	/**
	 * 專案的 G0 完成（clone 成功，D181，P0-09）：repo 的預設分支上已經有 Workspace 就進入「正常」，否則進入
	 * 「未初始化」。只能從「設定中」轉換。
	 */
	async completeSetup(idOrSlug: string, input: Readonly<{ workspaceFound: boolean }>, actor: ProjectActor): Promise<ProjectView> {
		return (await this.#transition(idOrSlug, actor, row => row.phase === 'setup' ? { phase: input.workspaceFound ? 'ready' : 'uninitialized' } : `The project is ${row.phase}; only a project being set up completes its setup.`))!
	}

	/**
	 * 專案預設分支上出現 Workspace（初始化變更集 merge 之後，或有人直接 push，P0-15）：「未初始化」→「正常」（29 §8、
	 * D181）。`details` 記進操作紀錄（例如看到 Workspace 的分支和 commit）。
	 */
	async markInitialized(idOrSlug: string, actor: ProjectActor, details: AuditDetails = {}): Promise<ProjectView> {
		return (await this.#transition(idOrSlug, actor, row => row.phase === 'uninitialized' ? { phase: 'ready' } : `The project is ${row.phase}; only an uninitialized project becomes ready.`, undefined, details))!
	}

	/**
	 * 認證失效成立或解除（D119，P0-09）：fetch 或 push 因為認證失敗時成立；專案管理者更新認證後解除，回到原本的
	 * 階段。設定中的專案還沒有 clone，不會認證失效。成立時 `failure` 是失敗的分類（例如 `auth`、`not_found`、
	 * `host_key`，D202），記進操作紀錄的 `details.failure`；不帶 git 的原始輸出（D205）。
	 */
	async setCredentialsFailed(idOrSlug: string, failed: boolean, actor: ProjectActor, failure?: string): Promise<ProjectView> {
		return (await this.#credentialsTransition(idOrSlug, failed, actor, undefined, failure))!
	}

	/**
	 * 只在 `condition` 成立時把專案標成認證失效（定期 fetch 用，`fetcher.ts`）：`condition` 在同一個交易裡、鎖住專案
	 * 之後執行，通常是比對連線設定版本的條件寫入（`holdsConnectionStamp`）。條件不成立時不改，回傳 undefined。
	 */
	markCredentialsFailedIf(idOrSlug: string, actor: ProjectActor, condition: (trx: Transaction<PlatformSchema>, projectId: string) => Promise<boolean>, failure?: string): Promise<ProjectView | undefined> {
		return this.#credentialsTransition(idOrSlug, true, actor, condition, failure)
	}

	#credentialsTransition(idOrSlug: string, failed: boolean, actor: ProjectActor, guard?: (trx: Transaction<PlatformSchema>, projectId: string) => Promise<boolean>, failure?: string): Promise<ProjectView | undefined> {
		return this.#transition(idOrSlug, actor, (row) => {
			if (failed && row.phase === 'setup') return 'A project being set up has no clone, so its credentials cannot fail.'
			if (failed === (row.credentials_failed_at !== null)) return failed ? 'The project\'s credentials are already marked as failed.' : 'The project\'s credentials are not marked as failed.'
			return { credentials_failed_at: failed ? this.#now() : null }
		}, guard, failed && failure !== undefined ? { failure } : {})
	}

	// ---- 職責 ----

	async #roles(executor: Executor, projectId: string): Promise<RoleView[]> {
		const rows = await executor.selectFrom('project_roles').selectAll().where('project_id', '=', projectId).orderBy('created_at').orderBy('id').execute()
		if (rows.length === 0) return []
		const permissions = await executor.selectFrom('project_role_permissions').select(['role_id', 'permission']).where('role_id', 'in', rows.map(row => row.id)).execute()
		return rows.map(row => Object.freeze({
			id: row.id,
			name: row.name,
			guidance: row.guidance,
			template: (roleTemplate(row.template ?? '')?.id ?? null),
			permissions: Object.freeze(inPermissionOrder(permissions.filter(item => item.role_id === row.id).map(item => item.permission))),
		}))
	}

	async #role(executor: Executor, projectId: string, roleId: string): Promise<RoleView> {
		const role = (await this.#roles(executor, projectId)).find(item => item.id === roleId)
		if (!role) throw new ProjectError('project.role_not_found', `No role ${JSON.stringify(roleId)} in this project.`)
		return role
	}

	async #assertRoleNameFree(executor: Executor, projectId: string, name: string, exceptId?: string): Promise<void> {
		const taken = await executor.selectFrom('project_roles').select('id').where('project_id', '=', projectId).where('name', '=', name).executeTakeFirst()
		if (taken && taken.id !== exceptId) throw new ProjectError('project.role_name_taken', `This project already has a role named ${JSON.stringify(name)}.`)
	}

	async #writePermissions(trx: Executor, roleId: string, permissions: readonly ProjectPermissionKey[]): Promise<void> {
		await trx.deleteFrom('project_role_permissions').where('role_id', '=', roleId).execute()
		for (const permission of permissions) await trx.insertInto('project_role_permissions').values({ role_id: roleId, permission }).execute()
	}

	/** 專案的職責：成員、平台管理員或 CLI 看得到。 */
	async listRoles(idOrSlug: string, actor: ProjectActor): Promise<readonly RoleView[]> {
		const row = await this.#row(this.#db, idOrSlug)
		await this.#requireReader(this.#db, row.id, actor)
		return this.#roles(this.#db, row.id)
	}

	/** 新增職責（專案管理）。給了 `template` 而沒給 `permissions` 時複製範本的權限。 */
	async createRole(idOrSlug: string, input: Readonly<{ name: unknown; permissions?: unknown; guidance?: unknown; template?: string }>, actor: ProjectActor): Promise<RoleView> {
		const template = input.template === undefined ? undefined : roleTemplate(input.template)
		if (input.template !== undefined && !template) throw new ProjectError('project.invalid_role', `There is no role template ${JSON.stringify(input.template)}.`)
		const name = normalizeRoleName(input.name)
		const permissions = input.permissions === undefined ? [...(template?.permissions ?? [])] : normalizePermissions(input.permissions)
		const guidance = normalizeGuidance(input.guidance)
		return this.#mutate(idOrSlug, actor, { operation: 'project.admin', change: 'roles', authorize: (trx, project) => this.#requireProjectAdmin(trx, project.id, actor) }, async (trx, project, now) => {
			await this.#assertRoleNameFree(trx, project.id, name)
			const id = generateUuidV7()
			await trx.insertInto('project_roles').values({ id, project_id: project.id, name, guidance, template: template?.id ?? null, created_at: now, updated_at: now }).execute()
			await this.#writePermissions(trx, id, permissions)
			await recordAudit(trx, { actor, action: 'project.role_created', scope: 'project', projectId: project.id, target: { kind: 'role', id }, details: { name, permissions, template: template?.id ?? null } }, now)
			return this.#role(trx, project.id, id)
		})
	}

	/**
	 * 改職責的名稱、權限或撰寫指引（專案管理）。拿掉 `project.admin` 讓專案失去最後一位專案管理時拒絕；封存時只能拿掉
	 * 權限（D197）。
	 */
	async updateRole(idOrSlug: string, roleId: string, changes: Readonly<{ name?: unknown; permissions?: unknown; guidance?: unknown }>, actor: ProjectActor): Promise<RoleView> {
		const name = changes.name === undefined ? undefined : normalizeRoleName(changes.name)
		const permissions = changes.permissions === undefined ? undefined : normalizePermissions(changes.permissions)
		const guidance = changes.guidance === undefined ? undefined : normalizeGuidance(changes.guidance)
		return this.#mutate(idOrSlug, actor, { operation: 'project.access_reduce', change: 'roles', authorize: (trx, project) => this.#requireProjectAdmin(trx, project.id, actor) }, async (trx, project, now) => {
			const current = await this.#role(trx, project.id, roleId)
			// 只拿掉權限是縮減存取，封存時也可以（D197）；改名、改指引或加權限要專案狀態開放 `project.admin`。
			const grows = (name !== undefined && name !== current.name) || (guidance !== undefined && guidance !== current.guidance) || (permissions?.some(key => !current.permissions.includes(key)) ?? false)
			if (grows) assertProjectAllows(flagsOf(project), 'project.admin')
			if (name !== undefined && name !== current.name) await this.#assertRoleNameFree(trx, project.id, name, roleId)
			const fields: string[] = []
			if (name !== undefined && name !== current.name) fields.push('name')
			if (guidance !== undefined && guidance !== current.guidance) fields.push('guidance')
			if (permissions !== undefined && permissions.join(',') !== current.permissions.join(',')) fields.push('permissions')
			if (fields.length === 0) return current
			await trx.updateTable('project_roles').set({ ...(name !== undefined ? { name } : {}), ...(guidance !== undefined ? { guidance } : {}), updated_at: now }).where('id', '=', roleId).execute()
			if (permissions !== undefined) await this.#writePermissions(trx, roleId, permissions)
			await recordAudit(trx, {
				actor,
				action: 'project.role_updated',
				scope: 'project',
				projectId: project.id,
				target: { kind: 'role', id: roleId },
				details: { name: name ?? current.name, fields, ...(permissions !== undefined ? { permissions, previousPermissions: current.permissions } : {}) },
			}, now)
			return this.#role(trx, project.id, roleId)
		})
	}

	/** 刪除職責（專案管理），擁有它的成員一併失去它。讓專案失去最後一位專案管理時拒絕；封存時也可以（D197）。 */
	deleteRole(idOrSlug: string, roleId: string, actor: ProjectActor): Promise<RoleView> {
		return this.#mutate(idOrSlug, actor, { operation: 'project.access_reduce', change: 'roles', authorize: (trx, project) => this.#requireProjectAdmin(trx, project.id, actor) }, async (trx, project, now) => {
			const current = await this.#role(trx, project.id, roleId)
			const holders = await trx.selectFrom('project_member_roles').select('account_id').where('project_id', '=', project.id).where('role_id', '=', roleId).execute()
			await trx.deleteFrom('project_member_roles').where('project_id', '=', project.id).where('role_id', '=', roleId).execute()
			await trx.deleteFrom('project_role_permissions').where('role_id', '=', roleId).execute()
			await trx.deleteFrom('project_roles').where('id', '=', roleId).execute()
			await recordAudit(trx, { actor, action: 'project.role_deleted', scope: 'project', projectId: project.id, target: { kind: 'role', id: roleId }, details: { name: current.name, permissions: current.permissions, holders: holders.map(holder => holder.account_id) } }, now)
			return current
		})
	}

	// ---- 成員 ----

	async #members(executor: Executor, projectId: string): Promise<MemberView[]> {
		const rows = await executor.selectFrom('project_members as m')
			.innerJoin('accounts as a', 'a.id', 'm.account_id')
			.select(['m.account_id', 'm.created_at', 'a.username', 'a.display_name', 'a.deactivated_at'])
			.where(MEMBER_PROJECT, '=', projectId)
			.orderBy('a.username')
			.execute()
		const roles = await this.#roles(executor, projectId)
		const assignments = await executor.selectFrom('project_member_roles').select(['account_id', 'role_id']).where('project_id', '=', projectId).execute()
		return rows.map((row) => {
			const held = roles.filter(role => assignments.some(item => item.account_id === row.account_id && item.role_id === role.id))
			const active = row.deactivated_at === null
			return Object.freeze({
				accountId: row.account_id,
				username: row.username,
				displayName: row.display_name,
				active,
				roleIds: Object.freeze(held.map(role => role.id)),
				permissions: Object.freeze(active ? unionOfPermissions(held) : []),
				joinedAt: iso(row.created_at)!,
			})
		})
	}

	async #member(executor: Executor, projectId: string, accountId: string): Promise<MemberView> {
		const member = (await this.#members(executor, projectId)).find(item => item.accountId === accountId)
		if (!member) throw new ProjectError('project.member_not_found', `The account ${JSON.stringify(accountId)} is not a member of this project.`)
		return member
	}

	async #checkRoleIds(executor: Executor, projectId: string, roleIds: readonly string[]): Promise<string[]> {
		if (!Array.isArray(roleIds) || roleIds.some(id => typeof id !== 'string')) throw new ProjectError('project.invalid_role', 'Roles are given as a list of role IDs.')
		const unique = [...new Set(roleIds)]
		const roles = await this.#roles(executor, projectId)
		const missing = unique.filter(id => !roles.some(role => role.id === id))
		if (missing.length > 0) throw new ProjectError('project.role_not_found', `No role ${missing.map(id => JSON.stringify(id)).join(', ')} in this project.`)
		return unique
	}

	async #setRoles(trx: Executor, projectId: string, accountId: string, roleIds: readonly string[]): Promise<void> {
		await trx.deleteFrom('project_member_roles').where('project_id', '=', projectId).where('account_id', '=', accountId).execute()
		for (const roleId of roleIds) await trx.insertInto('project_member_roles').values({ project_id: projectId, account_id: accountId, role_id: roleId }).execute()
	}

	/** 專案的成員（含停用中的帳號，`active: false`）：成員、平台管理員或 CLI 看得到。 */
	async listMembers(idOrSlug: string, actor: ProjectActor): Promise<readonly MemberView[]> {
		const row = await this.#row(this.#db, idOrSlug)
		await this.#requireReader(this.#db, row.id, actor)
		return this.#members(this.#db, row.id)
	}

	/** 加入成員（專案管理）。帳號要存在而且啟用中；`roleIds` 可以是空的（只有基本能力，D122）。 */
	addMember(idOrSlug: string, input: Readonly<{ accountId: string; roleIds?: readonly string[] }>, actor: ProjectActor): Promise<MemberView> {
		return this.#mutate(idOrSlug, actor, { operation: 'project.admin', change: 'members', authorize: (trx, project) => this.#requireProjectAdmin(trx, project.id, actor) }, async (trx, project, now) => {
			const account = await this.#assertActiveAccount(trx, input.accountId)
			const roleIds = await this.#checkRoleIds(trx, project.id, input.roleIds ?? [])
			const existing = await trx.selectFrom('project_members').select('account_id').where('project_id', '=', project.id).where('account_id', '=', input.accountId).executeTakeFirst()
			if (existing) throw new ProjectError('project.member_exists', `${account.username} is already a member of this project; change their roles instead.`)
			await trx.insertInto('project_members').values({ project_id: project.id, account_id: input.accountId, created_at: now }).execute()
			await this.#setRoles(trx, project.id, input.accountId, roleIds)
			await recordAudit(trx, { actor, action: 'project.member_added', scope: 'project', projectId: project.id, target: { kind: 'account', id: input.accountId }, details: { username: account.username, roleIds } }, now)
			return this.#member(trx, project.id, input.accountId)
		})
	}

	/** 換掉成員的職責（專案管理）。讓專案失去最後一位專案管理時拒絕；封存時只能拿掉職責（D197）。 */
	setMemberRoles(idOrSlug: string, accountId: string, roleIds: readonly string[], actor: ProjectActor): Promise<MemberView> {
		return this.#mutate(idOrSlug, actor, { operation: 'project.access_reduce', change: 'members', authorize: (trx, project) => this.#requireProjectAdmin(trx, project.id, actor) }, async (trx, project, now) => {
			const current = await this.#member(trx, project.id, accountId)
			const next = await this.#checkRoleIds(trx, project.id, roleIds)
			if ([...next].sort().join(',') === [...current.roleIds].sort().join(',')) return current
			// 只拿掉職責是縮減存取，封存時也可以（D197）；多給職責要專案狀態開放 `project.admin`。
			if (next.some(id => !current.roleIds.includes(id))) assertProjectAllows(flagsOf(project), 'project.admin')
			await this.#setRoles(trx, project.id, accountId, next)
			await recordAudit(trx, { actor, action: 'project.member_roles_changed', scope: 'project', projectId: project.id, target: { kind: 'account', id: accountId }, details: { username: current.username, roleIds: next, previousRoleIds: current.roleIds } }, now)
			return this.#member(trx, project.id, accountId)
		})
	}

	/** 移除成員（專案管理）。最後一位啟用中的專案管理不能移除（22 §1.1）；封存時也可以（D197）。 */
	removeMember(idOrSlug: string, accountId: string, actor: ProjectActor): Promise<MemberView> {
		return this.#mutate(idOrSlug, actor, { operation: 'project.access_reduce', change: 'members', authorize: (trx, project) => this.#requireProjectAdmin(trx, project.id, actor) }, async (trx, project, now) => {
			const current = await this.#member(trx, project.id, accountId)
			await trx.deleteFrom('project_member_roles').where('project_id', '=', project.id).where('account_id', '=', accountId).execute()
			await trx.deleteFrom('project_members').where('project_id', '=', project.id).where('account_id', '=', accountId).execute()
			// 他在這個專案的核准一併刪除，重新加入也不會回來（22 §2.1〔推得：D123、D177〕，P0-12）。
			const removedApprovals = await deleteMemberApprovals(trx, { projectId: project.id, accountId, actor, reason: 'member_removed' }, now)
			// 他在這個專案的 token 一併撤銷，重新加入也不會回來（22 §1.2，P0-07）。
			const revoked = await revokeTokens(trx, { projectId: project.id, accountId }, { actor, reason: 'member_removed', now })
			await recordAudit(trx, { actor, action: 'project.member_removed', scope: 'project', projectId: project.id, target: { kind: 'account', id: accountId }, details: { username: current.username, roleIds: current.roleIds, revokedTokens: revoked.map(token => token.id), removedApprovals: [...removedApprovals] } }, now)
			return current
		})
	}

	/**
	 * 平台管理員（或 CLI）把自己或別人加成專案管理（29 §2）：不是成員就先加入，再給一個擁有 `project.admin` 的
	 * 職責。`roleId` 沒給時用從「專案管理」範本建立的職責，沒有的話用第一個擁有 `project.admin` 的職責。記進
	 * 平台層級的 audit log（`project.admin_assigned`，`self` 標明是不是指派自己）。
	 */
	async assignProjectAdmin(idOrSlug: string, input: Readonly<{ accountId: string; roleId?: string }>, actor: ProjectActor): Promise<MemberView> {
		// 先確認是平台管理員，才鎖專案那一列。看不到專案的人不管 slug 存不存在都得到 `project.not_found`，不能探測。
		if (actorAccountId(actor) !== undefined) await this.#requirePlatformAdminOn(this.#db, idOrSlug, actor, 'Only a platform administrator can do this.')
		return this.#mutate(idOrSlug, actor, { operation: 'project.admin', change: 'members', authorize: trx => this.#requirePlatformAdmin(trx, actor) }, async (trx, project, now) => {
			const account = await this.#assertActiveAccount(trx, input.accountId)
			const roles = await this.#roles(trx, project.id)
			const role = input.roleId !== undefined
				? roles.find(item => item.id === input.roleId)
				: roles.find(item => item.template === 'project-admin' && item.permissions.includes(PROJECT_ADMIN_KEY)) ?? roles.find(item => item.permissions.includes(PROJECT_ADMIN_KEY))
			if (input.roleId !== undefined && !role) throw new ProjectError('project.role_not_found', `No role ${JSON.stringify(input.roleId)} in this project.`)
			if (!role?.permissions.includes(PROJECT_ADMIN_KEY))
				throw new ProjectError('project.no_admin_role', role ? `The role ${role.name} does not hold project.admin.` : 'This project has no role holding project.admin; create one first.')
			const existing = await trx.selectFrom('project_members').select('account_id').where('project_id', '=', project.id).where('account_id', '=', input.accountId).executeTakeFirst()
			if (!existing) await trx.insertInto('project_members').values({ project_id: project.id, account_id: input.accountId, created_at: now }).execute()
			const held = await trx.selectFrom('project_member_roles').select('role_id').where('project_id', '=', project.id).where('account_id', '=', input.accountId).where('role_id', '=', role.id).executeTakeFirst()
			if (!held) await trx.insertInto('project_member_roles').values({ project_id: project.id, account_id: input.accountId, role_id: role.id }).execute()
			await recordAudit(trx, {
				actor,
				action: 'project.admin_assigned',
				projectId: project.id,
				target: { kind: 'account', id: input.accountId },
				details: { username: account.username, project: project.slug, roleId: role.id, roleName: role.name, self: actorAccountId(actor) === input.accountId, addedAsMember: !existing },
			}, now)
			// 成員和職責的變更也記進專案的操作紀錄（22 §4）：專案的成員看得到平台管理員把誰加進了專案。
			if (!existing || !held) {
				const roleIds = (await trx.selectFrom('project_member_roles').select('role_id').where('project_id', '=', project.id).where('account_id', '=', input.accountId).execute()).map(item => item.role_id).sort()
				await recordAudit(trx, {
					actor,
					action: existing ? 'project.member_roles_changed' : 'project.member_added',
					scope: 'project',
					projectId: project.id,
					target: { kind: 'account', id: input.accountId },
					details: { username: account.username, roleIds, ...(existing ? { previousRoleIds: roleIds.filter(id => id !== role.id) } : {}), adminAssignment: true },
				}, now)
			}
			return this.#member(trx, project.id, input.accountId)
		})
	}

	// ---- 封存和刪除（29 §7、D136、D185）----

	/**
	 * 把專案設成封存（唯讀）。專案管理或平台管理員；記進平台 audit log。D185 前面的步驟（停止 merge、等佇列清空、
	 * 歸檔 merge）和之後的 `registry.unload` 由伺服器的 `lifecycle.ts` 負責，`details` 帶它們的結果（例如還沒歸檔
	 * 的留言串）。
	 */
	async archive(idOrSlug: string, actor: ProjectActor, details: AuditEventInput['details'] = {}): Promise<ProjectView> {
		return this.#setArchived(idOrSlug, actor, true, details)
	}

	/** 解除封存。專案管理或平台管理員；記進平台 audit log。 */
	async unarchive(idOrSlug: string, actor: ProjectActor): Promise<ProjectView> {
		return this.#setArchived(idOrSlug, actor, false, {})
	}

	/** 封存前的檢查（權限和狀態），不改任何東西；伺服器在開始 D185 的步驟之前呼叫。 */
	async checkArchive(idOrSlug: string, actor: ProjectActor, archive: boolean): Promise<ProjectView> {
		const row = await this.#row(this.#db, idOrSlug)
		await this.#requireProjectOrPlatformAdmin(this.#db, row.id, actor)
		assertProjectAllows(flagsOf(row), archive ? 'project.archive' : 'project.unarchive')
		return this.#viewOf(this.#db, row)
	}

	async #setArchived(idOrSlug: string, actor: ProjectActor, archive: boolean, details: AuditEventInput['details']): Promise<ProjectView> {
		let projectId = ''
		const view = await this.#transaction(async (trx) => {
			const row = await this.#lockedRow(trx, idOrSlug)
			projectId = row.id
			await this.#requireProjectOrPlatformAdmin(trx, row.id, actor)
			assertProjectAllows(flagsOf(row), archive ? 'project.archive' : 'project.unarchive')
			const now = this.#now()
			await trx.updateTable('projects').set({ archived_at: archive ? now : null, updated_at: now }).where('id', '=', row.id).execute()
			await recordAudit(trx, { actor, action: archive ? 'project.archived' : 'project.unarchived', projectId: row.id, target: { kind: 'project', id: row.id }, details: { slug: row.slug, name: row.name, ...details } }, now)
			const next = await this.#row(trx, row.id)
			// 每個狀態轉換都記進專案的操作紀錄（29 §8），封存和解除封存另外記在平台這一層。
			await recordAudit(trx, { actor, action: 'project.state_changed', scope: 'project', projectId: row.id, target: { kind: 'project', id: row.id }, details: { from: projectStateNames(flagsOf(row)), to: projectStateNames(flagsOf(next)) } }, now)
			return this.#viewOf(trx, next)
		})
		this.#emit({ projectId, kind: 'state' })
		return view
	}

	/**
	 * 開始刪除專案（29 §7）：只有平台管理員，只能刪除已封存的專案，而且要輸入專案名稱確認。通過時標成刪除進行中
	 * （端點從這時起消失），伺服器接著刪遠端備份 ref、`registry.unload`、刪資料目錄，最後呼叫
	 * {@link finishDelete}。已經在刪除中的專案可以再呼叫一次（上次中斷時重試）。
	 */
	async beginDelete(idOrSlug: string, input: Readonly<{ confirmName: unknown }>, actor: ProjectActor): Promise<Readonly<{ id: string; slug: string; name: string }>> {
		let projectId = ''
		// 平台管理員的檢查在鎖那一列之前（不能拿刪除去擋別人的寫入）。
		await this.#requireDeleter(this.#db, idOrSlug, actor)
		const outcome = await this.#transaction(async (trx) => {
			const found = await this.#findRow(trx, idOrSlug)
			if (!found) throw new ProjectError('project.not_found', `No project ${JSON.stringify(idOrSlug)}.`)
			await trx.updateTable('projects').set(eb => ({ updated_at: eb.ref('updated_at') })).where('id', '=', found.id).execute()
			const row = (await this.#findRow(trx, found.id))!
			projectId = row.id
			await this.#requireDeleter(trx, row.id, actor)
			this.#assertDeletable(row, input)
			if (row.deleting_at === null) {
				const now = this.#now()
				await trx.updateTable('projects').set({ deleting_at: now }).where('id', '=', row.id).execute()
				// 刪除可能停在中途：開始刪除就先記一筆，平台上看得出是誰在什麼時候開始的。
				await recordAudit(trx, { actor, action: 'project.delete_started', projectId: row.id, target: { kind: 'project', id: row.id }, details: { slug: row.slug, name: row.name } }, now)
			}
			return { id: row.id, slug: row.slug, name: row.name }
		})
		this.#emit({ projectId, kind: 'deleted' })
		return outcome
	}

	/** 刪除只限平台管理員（29 §7）；CLI 也不行（刪除要伺服器的 runtime，`lifecycle.ts`）。 */
	async #requireDeleter(executor: Executor, idOrSlug: string, actor: ProjectActor): Promise<void> {
		const message = 'Only a platform administrator can delete a project.'
		if (actor.kind !== 'account') throw new ProjectError('platform.admin_required', message)
		await this.#requirePlatformAdminOn(executor, idOrSlug, actor, message)
	}

	/** 對一個專案做只限平台管理員的事：看不到這個專案的人（不是成員）得到 `project.not_found`，和專案不存在一樣；成員得到權限的拒絕。 */
	async #requirePlatformAdminOn(executor: Executor, idOrSlug: string, actor: ProjectActor, message: string): Promise<void> {
		if (await this.#actorIsPlatformAdmin(executor, actor)) return
		const row = await this.#findRow(executor, idOrSlug)
		if (!row || row.deleting_at !== null || !await this.#actorMembership(executor, row.id, actor)) throw notFound()
		throw new ProjectError('platform.admin_required', message)
	}

	/** 已封存（或已經在刪除中，重試），而且輸入的名稱相符。 */
	#assertDeletable(row: ProjectRow, input: Readonly<{ confirmName: unknown }>): void {
		if (row.deleting_at === null) assertProjectAllows(flagsOf(row), 'project.delete')
		const typed = typeof input.confirmName === 'string' ? input.confirmName.trim().normalize('NFC') : ''
		if (typed !== row.name) throw new ProjectError('project.name_mismatch', 'Type the project\'s name exactly to confirm deleting it.')
	}

	/**
	 * 刪除前的檢查（權限、已封存、名稱），不改也不鎖任何東西：伺服器在進入寫入閘門的獨占區段之前呼叫，所以權限不足
	 * 或還沒封存的刪除請求不會排在寫入後面、也不會擋住寫入（`lifecycle.ts`）。回傳專案 ID。
	 */
	async checkDelete(idOrSlug: string, input: Readonly<{ confirmName: unknown }>, actor: ProjectActor): Promise<string> {
		await this.#requireDeleter(this.#db, idOrSlug, actor)
		const row = await this.#findRow(this.#db, idOrSlug)
		if (!row) throw new ProjectError('project.not_found', `No project ${JSON.stringify(idOrSlug)}.`)
		this.#assertDeletable(row, input)
		return row.id
	}

	/**
	 * 完成刪除（29 §7）：刪掉資料庫裡這個專案的資料（成員、職責、專案層級的紀錄、專案本身；token、留言串、核准、
	 * Git 認證由各自的工作項目加進 `extraTables`），記進平台 audit log。只能在 {@link beginDelete} 之後呼叫。
	 */
	async finishDelete(projectId: string, actor: ProjectActor, details: AuditEventInput['details'] = {}, extraTables: readonly ((trx: Executor, projectId: string) => Promise<void>)[] = []): Promise<void> {
		await this.#transaction(async (trx) => {
			// 先鎖住專案那一列：同時在記這個專案紀錄的交易（停用帳號、撤銷 token、定期 fetch 都先鎖專案，`operation-log.ts`）
			// 要嘛先 commit、這裡連同它記的一起刪掉，要嘛等這裡 commit 之後發現專案不在了、什麼都不記。
			await trx.updateTable('projects').set(eb => ({ updated_at: eb.ref('updated_at') })).where('id', '=', projectId).execute()
			const row = await this.#findRow(trx, projectId)
			if (!row || row.id !== projectId) return
			if (row.deleting_at === null) throw new ProjectError('project.invalid_transition', 'Start deleting the project first.')
			for (const remove of extraTables) await remove(trx, row.id)
			await trx.deleteFrom('project_member_roles').where('project_id', '=', row.id).execute()
			await trx.deleteFrom('project_members').where('project_id', '=', row.id).execute()
			const roleIds = (await trx.selectFrom('project_roles').select('id').where('project_id', '=', row.id).execute()).map(role => role.id)
			if (roleIds.length > 0) await trx.deleteFrom('project_role_permissions').where('role_id', 'in', roleIds).execute()
			await trx.deleteFrom('project_roles').where('project_id', '=', row.id).execute()
			// 專案自己的紀錄跟著刪掉，刪除本身記在平台這一層（29 §7）。
			await trx.deleteFrom('audit_log').where('scope', '=', 'project').where('project_id', '=', row.id).execute()
			// 寫入和 merge 被拒的計數、回填的紀錄也一起刪（D480；記的時候先鎖專案，`rejections/counts.ts`）。
			await trx.deleteFrom('rejection_counts').where('project_id', '=', row.id).execute()
			await trx.deleteFrom('rejection_count_backfills').where('project_id', '=', row.id).execute()
			await trx.deleteFrom('projects').where('id', '=', row.id).execute()
			await recordAudit(trx, { actor, action: 'project.deleted', projectId: row.id, target: { kind: 'project', id: row.id }, details: { slug: row.slug, name: row.name, ...details } }, this.#now())
		})
		this.#emit({ projectId, kind: 'deleted' })
	}

	/**
	 * 專案的操作紀錄（22 §4、29 §8；事件見 `accounts/audit.ts`），新的在前，可以篩選和分頁：給成員（包括這個專案的
	 * token；所有成員都能讀取專案的全部內容，22 §1.1、D122）和 CLI。平台管理員不會自動看到專案內容（29 §2），把自己
	 * 加進專案之後才看得到；平台層級的紀錄另外在平台 audit log。不是成員的人得到 `project.not_found`。
	 */
	async projectOperationLog(idOrSlug: string, actor: ProjectActor, query: Omit<AuditQuery, 'scope' | 'projectId' | 'includeTokenNames'> = {}): Promise<AuditPage> {
		const row = await this.#row(this.#db, idOrSlug)
		const membership = actorAccountId(actor) === undefined ? undefined : await this.#actorMembership(this.#db, row.id, actor)
		if (actorAccountId(actor) !== undefined && !membership) throw notFound()
		const page = await queryAudit(this.#db, { ...query, scope: 'project', projectId: row.id, includeTokenNames: true })
		if (!membership || membership.permissions.includes(PROJECT_ADMIN_KEY)) return page
		// 認證的種類和指紋只給專案管理（D577 (2)）；讀的時候拿掉，以前的紀錄也一樣。
		return { ...page, events: page.events.map(event => event.action === 'project.credential_set' ? { ...event, details: {} } : event) }
	}

	/** {@link projectOperationLog} 的第一頁。 */
	async projectAudit(idOrSlug: string, actor: ProjectActor, options: Readonly<{ limit?: number }> = {}): Promise<readonly AuditEvent[]> {
		return (await this.projectOperationLog(idOrSlug, actor, options.limit !== undefined ? { limit: options.limit } : {})).events
	}
}
