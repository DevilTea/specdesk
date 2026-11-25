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
 * 登入成功或失敗不記：RFC 沒有要求，失敗交給頻率限制處理，也不讓猜密碼的人灌爆資料庫。
 * `details` 不放機密（權杖、密碼、雜湊都不放）。
 */
export type AuditActor
	= | Readonly<{ kind: 'account'; accountId: string }>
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

export type AuditEventInput = Readonly<{
	actor: AuditActor
	action: AuditAction
	target?: Readonly<{ kind: string; id: string }>
	details?: Readonly<Record<string, string | number | boolean | null | readonly string[]>>
}>

export type AuditEvent = Readonly<{
	id: string
	occurredAt: string
	scope: string
	actor: Readonly<{ kind: string; accountId: string | null; label: string | null }>
	action: string
	target: Readonly<{ kind: string; id: string }> | null
	details: Readonly<Record<string, unknown>> | null
}>

/** 在 `executor`（通常是一個交易）裡記一筆平台層級的事件。 */
export async function recordAudit(executor: Kysely<PlatformSchema>, event: AuditEventInput, now: number): Promise<void> {
	await executor.insertInto('audit_log').values({
		id: generateUuidV7(),
		occurred_at: now,
		scope: 'platform',
		project_id: null,
		actor_kind: event.actor.kind,
		actor_account_id: event.actor.kind === 'account' ? event.actor.accountId : null,
		actor_label: event.actor.kind === 'cli' ? event.actor.label : null,
		action: event.action,
		target_kind: event.target?.kind ?? null,
		target_id: event.target?.id ?? null,
		details: event.details ? JSON.stringify(event.details) : null,
	}).execute()
}

/** 最近的平台事件，新的在前；`targetId` 只列某個對象的事件。 */
export async function listAudit(db: Kysely<PlatformSchema>, options: Readonly<{ limit?: number; targetId?: string }> = {}): Promise<readonly AuditEvent[]> {
	let query = db.selectFrom('audit_log').selectAll().where('scope', '=', 'platform')
	if (options.targetId !== undefined) query = query.where('target_id', '=', options.targetId)
	const rows = await query.orderBy('occurred_at', 'desc').orderBy('id', 'desc').limit(Math.min(Math.max(options.limit ?? 100, 1), 1000)).execute()
	return rows.map(row => Object.freeze({
		id: row.id,
		occurredAt: new Date(Number(row.occurred_at)).toISOString(),
		scope: row.scope,
		actor: Object.freeze({ kind: row.actor_kind, accountId: row.actor_account_id, label: row.actor_label }),
		action: row.action,
		target: row.target_kind !== null && row.target_id !== null ? Object.freeze({ kind: row.target_kind, id: row.target_id }) : null,
		details: row.details === null ? null : JSON.parse(row.details) as Record<string, unknown>,
	}))
}
