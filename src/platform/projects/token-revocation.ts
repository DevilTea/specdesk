import type { Kysely } from 'kysely'

import { recordAudit, type AuditActor } from '../accounts/audit'
import type { PlatformSchema } from '../database/schema'

/**
 * 撤銷 token 的共用寫法（P0-07）：把 `revoked_at` 寫進資料庫，每個 token 在它的專案記一筆 `project.token_revoked`。
 * 呼叫端在自己的交易裡呼叫，和造成撤銷的變更一起 commit：
 *
 * - `owner`：擁有者自己（22 §1.2）；`project_admin`：專案管理者撤銷成員的 token（D200）；`cli`：主機上的 CLI（D193）；
 * - `max_lifetime`：平台調低最長效期之後，有效期間超過新上限的 token（D199）；
 * - `member_removed`：移出專案（22 §1.2）；`account_deactivated`：停用帳號（29 §2）。
 *
 * 撤銷之後就不會回來：恢復帳號、重新加入專案或把最長效期調回去都一樣。這個模組不依賴專案和帳號的服務，所以兩邊
 * （`ProjectService`、`AccountService`）都能在自己的交易裡用。
 */
export const TOKEN_REVOCATION_REASONS = Object.freeze(['owner', 'project_admin', 'cli', 'max_lifetime', 'member_removed', 'account_deactivated'] as const)
export type TokenRevocationReason = typeof TOKEN_REVOCATION_REASONS[number]

export type RevokedToken = Readonly<{ id: string; projectId: string; accountId: string; type: string }>

export type TokenRevocationTarget = Readonly<{
	tokenIds?: readonly string[]
	projectId?: string
	accountId?: string
	/** 只撤銷有效期間（`expires_at - created_at`）超過這個毫秒數的 token（D199）。 */
	lifetimeOverMs?: number
}>

export async function revokeTokens(
	trx: Kysely<PlatformSchema>,
	target: TokenRevocationTarget,
	input: Readonly<{ actor: AuditActor; reason: TokenRevocationReason; now: number }>,
): Promise<readonly RevokedToken[]> {
	if (target.tokenIds !== undefined && target.tokenIds.length === 0) return []
	let query = trx.selectFrom('project_tokens').select(['id', 'project_id', 'account_id', 'type', 'created_at', 'expires_at']).where('revoked_at', 'is', null)
	if (target.tokenIds !== undefined) query = query.where('id', 'in', [...target.tokenIds])
	if (target.projectId !== undefined) query = query.where('project_id', '=', target.projectId)
	if (target.accountId !== undefined) query = query.where('account_id', '=', target.accountId)
	let rows = await query.orderBy('created_at').orderBy('id').execute()
	if (target.lifetimeOverMs !== undefined) {
		const limit = target.lifetimeOverMs
		// 已經過期的 token 本來就不能用，不必再撤銷。
		rows = rows.filter(row => Number(row.expires_at) > input.now && Number(row.expires_at) - Number(row.created_at) > limit)
	}
	if (rows.length === 0) return []
	const revokedBy = input.actor.kind === 'account' ? input.actor.accountId : input.actor.kind === 'cli' ? `cli:${input.actor.label}` : 'system'
	for (const row of rows) {
		await trx.updateTable('project_tokens').set({ revoked_at: input.now, revoked_by: revokedBy, revoked_reason: input.reason }).where('id', '=', row.id).where('revoked_at', 'is', null).execute()
		await recordAudit(trx, {
			actor: input.actor,
			action: 'project.token_revoked',
			scope: 'project',
			projectId: row.project_id,
			target: { kind: 'token', id: row.id },
			details: { type: row.type, owner: row.account_id, reason: input.reason },
		}, input.now)
	}
	return rows.map(row => Object.freeze({ id: row.id, projectId: row.project_id, accountId: row.account_id, type: row.type }))
}
