import type { Kysely } from 'kysely'

import { generateUuidV7 } from '../../domain/uuid-v7'
import type { PlatformSchema } from '../database/schema'

/**
 * 平台層級的 audit log（29 §2、§3，D128、D187）：寫在 `audit_log` 表格，和造成它的資料變更在同一個交易裡
 * commit。P0-16 把操作紀錄擴充到專案時沿用同一個表格（`scope`、`project_id`）。
 *
 * P0-05 記下的事件（`action`）：
 * - `account.created`：建立帳號（同時產生第一個設定連結）。
 * - `account.setup_link_regenerated`：重新產生設定連結；舊連結、密碼和既有 session 一起作廢（D187）。
 * - `account.password_set`：用設定連結設定了密碼。
 * - `account.deactivated`、`account.restored`：停用、恢復（D187）。
 * - `account.admin_granted`、`account.admin_revoked`：平台管理員的旗標。
 * - `account.updated`：顯示名稱或 email。
 *
 * P0-06 記下的事件：
 * - 平台層級（`scope` 是 `platform`，帶 `project_id`，29 §2、§7）：`project.created`、`project.admin_assigned`
 *   （平台管理員把自己或別人加成專案管理）、`project.archived`、`project.unarchived`、`project.delete_started`（刪除
 *   可能停在中途，開始時先記）、`project.deleted`。封存和解除封存同時記一筆專案層級的 `project.state_changed`。
 * - 專案層級（`scope` 是 `project`，22 §1.1、§4，29 §8；刪除專案時跟著刪掉）：`project.member_added`、
 *   `project.member_removed`、`project.member_roles_changed`、`project.role_created`、`project.role_updated`、
 *   `project.role_deleted`、`project.state_changed`。P0-16 的操作紀錄沿用這些紀錄。
 *
 * P0-07 記下的事件（專案層級）：`project.token_created`、`project.token_updated`（D198）、`project.token_revoked`（22 §1.2；
 * `details.reason` 是撤銷的原因，包括 D199 的最長效期和 D200 的專案管理者撤銷）。`details` 只有 token 的
 * 內部 ID、類型、擁有者、職責、範圍和到期時間，不放 token 字串或雜湊。
 *
 * 登入成功或失敗不記：RFC 沒有要求，失敗交給頻率限制處理，也不讓猜密碼的人灌爆資料庫。
 * `details` 不放機密（權杖、密碼、雜湊都不放）。
 */
export type AuditActor
	= | Readonly<{
		kind: 'account'
		accountId: string
		/**
		 * 透過專案的 token 操作時（P0-07，22 §1.2 的〔推得：D123〕）：token 和它這次請求有效的權限。專案服務的授權用這組
		 * 權限（不是帳號的全部權限），audit log 的 `actor_label` 記成 `token:<id>`。
		 */
		via?: Readonly<{ tokenId: string; projectId: string; permissions: readonly string[] }>
	}>
		| Readonly<{ kind: 'cli'; label: string }>
		| Readonly<{ kind: 'anonymous' }>
		| Readonly<{ kind: 'system' }>

export type AuditAction
	= | 'account.created'
		| 'account.setup_link_regenerated'
		| 'account.password_set'
		| 'account.deactivated'
		| 'account.restored'
		| 'account.admin_granted'
		| 'account.admin_revoked'
		| 'account.updated'
		| 'project.created'
		| 'project.admin_assigned'
		| 'project.archived'
		| 'project.unarchived'
		| 'project.delete_started'
		| 'project.deleted'
		| 'project.member_added'
		| 'project.member_removed'
		| 'project.member_roles_changed'
		| 'project.role_created'
		| 'project.role_updated'
		| 'project.role_deleted'
		| 'project.state_changed'
		| 'project.token_created'
		| 'project.token_revoked'
		| 'project.token_updated'
		| 'project.repository_configured'
		| 'project.credential_set'
		| 'project.repository_verified'

/** 紀錄屬於平台還是某個專案（`audit_log.scope`）。 */
export type AuditScope = 'platform' | 'project'

export type AuditEventInput = Readonly<{
	actor: AuditActor
	action: AuditAction
	target?: Readonly<{ kind: string; id: string }>
	details?: Readonly<Record<string, string | number | boolean | null | readonly string[]>>
	/** 預設是 `platform`。`project` 時一定要有 `projectId`。 */
	scope?: AuditScope
	/** 相關的專案（平台層級的專案事件也帶）。 */
	projectId?: string
}>

export type AuditEvent = Readonly<{
	id: string
	occurredAt: string
	scope: string
	projectId: string | null
	actor: Readonly<{ kind: string; accountId: string | null; label: string | null }>
	action: string
	target: Readonly<{ kind: string; id: string }> | null
	details: Readonly<Record<string, unknown>> | null
}>

/** 在 `executor`（通常是一個交易）裡記一筆平台層級的事件。 */
export async function recordAudit(executor: Kysely<PlatformSchema>, event: AuditEventInput, now: number): Promise<void> {
	if (event.scope === 'project' && event.projectId === undefined) throw new Error('A project-scoped audit event needs a project ID.')
	await executor.insertInto('audit_log').values({
		id: generateUuidV7(),
		occurred_at: now,
		scope: event.scope ?? 'platform',
		project_id: event.projectId ?? null,
		actor_kind: event.actor.kind,
		actor_account_id: event.actor.kind === 'account' ? event.actor.accountId : null,
		actor_label: event.actor.kind === 'cli' ? event.actor.label : event.actor.kind === 'account' && event.actor.via ? `token:${event.actor.via.tokenId}` : null,
		action: event.action,
		target_kind: event.target?.kind ?? null,
		target_id: event.target?.id ?? null,
		details: event.details ? JSON.stringify(event.details) : null,
	}).execute()
}

/**
 * 最近的事件，新的在前；預設只列平台層級的事件。`targetId` 只列某個對象的事件，`projectId` 只列某個專案的事件，
 * `scope` 選平台或專案層級。
 */
export async function listAudit(db: Kysely<PlatformSchema>, options: Readonly<{ limit?: number; targetId?: string; projectId?: string; scope?: AuditScope }> = {}): Promise<readonly AuditEvent[]> {
	let query = db.selectFrom('audit_log').selectAll().where('scope', '=', options.scope ?? 'platform')
	if (options.targetId !== undefined) query = query.where('target_id', '=', options.targetId)
	if (options.projectId !== undefined) query = query.where('project_id', '=', options.projectId)
	const rows = await query.orderBy('occurred_at', 'desc').orderBy('id', 'desc').limit(Math.min(Math.max(options.limit ?? 100, 1), 1000)).execute()
	return rows.map(row => Object.freeze({
		id: row.id,
		occurredAt: new Date(Number(row.occurred_at)).toISOString(),
		scope: row.scope,
		projectId: row.project_id,
		actor: Object.freeze({ kind: row.actor_kind, accountId: row.actor_account_id, label: row.actor_label }),
		action: row.action,
		target: row.target_kind !== null && row.target_id !== null ? Object.freeze({ kind: row.target_kind, id: row.target_id }) : null,
		details: row.details === null ? null : JSON.parse(row.details) as Record<string, unknown>,
	}))
}
