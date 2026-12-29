import type { Kysely } from 'kysely'

import { recordAudit, type AuditActor } from '../accounts/audit'
import { deleteMemberApprovals } from '../change-sets/approval-rows'
import type { PlatformSchema } from '../database/schema'
import { isProjectPhase, type ProjectStateFlags } from './state'

/**
 * 專案操作紀錄的共用寫法（P0-16、22 §4）：不經過 `ProjectService` 的交易、但要記進專案操作紀錄的地方用（帳號的停用和
 * 恢復、token 的撤銷、定期 fetch）。這個模組不依賴專案和帳號的服務，兩邊都能在自己的交易裡用。
 *
 * **上鎖的順序**（PostgreSQL 的列鎖；SQLite 的 `BEGIN IMMEDIATE` 本來就讓寫入依序執行）：同一個交易要鎖好幾種列時，
 * 一律照「帳號 → 專案（多個時依專案 ID 的順序）→ token」。停用帳號（帳號 → 專案 → token）、建立 token（帳號 → 專案）、
 * 專案服務的成員和職責變更（專案 → token）、撤銷 token（專案 → token）、刪除專案（專案 → token）都照這個順序，所以
 * 兩個交易不會各拿一半、互相等待。
 */

/**
 * 鎖住專案那一列（不改值的 UPDATE），專案還在、沒有在刪除時回傳 true。先鎖住專案再記：刪除專案的交易（`finishDelete`）
 * 要嘛先 commit（這裡就不記），要嘛等這裡 commit 之後連同這一筆一起刪掉，不會留下對不到專案的紀錄。
 */
export async function lockLiveProject(trx: Kysely<PlatformSchema>, projectId: string): Promise<boolean> {
	const locked = await trx.updateTable('projects').set(eb => ({ updated_at: eb.ref('updated_at') })).where('id', '=', projectId).where('deleting_at', 'is', null).executeTakeFirst()
	return Number(locked.numUpdatedRows) > 0
}

/**
 * 和 {@link lockLiveProject} 一樣鎖住專案，另外回傳鎖住之後的狀態；專案不在或正在刪除時回傳 undefined。封存和認證失效也更新同一列，所以
 * 照這個狀態做的事，和狀態的轉換依序執行。
 */
export async function lockLiveProjectState(trx: Kysely<PlatformSchema>, projectId: string): Promise<ProjectStateFlags | undefined> {
	if (!await lockLiveProject(trx, projectId)) return undefined
	const row = await trx.selectFrom('projects').select(['phase', 'archived_at', 'credentials_failed_at']).where('id', '=', projectId).executeTakeFirstOrThrow()
	if (!isProjectPhase(row.phase)) throw new Error(`The project ${projectId} has an unknown phase ${JSON.stringify(row.phase)}.`)
	return { phase: row.phase, archived: row.archived_at !== null, credentialsFailed: row.credentials_failed_at !== null, deleted: false }
}

/**
 * 帳號停用或恢復時（29 §2：這個人在所有專案的成員關係一起失效、恢復後回來），在這個人是成員的每個專案記一筆
 * `project.member_deactivated` 或 `project.member_reactivated`。成員關係的資料本身不動（查詢時排除停用中的帳號），
 * 所以專案的成員從操作紀錄才看得出那個人為什麼不見了、專案為什麼變成「沒有人管理」（D187）。
 *
 * 呼叫端已經鎖住帳號那一列；這裡依專案 ID 的順序鎖住專案，所以要在撤銷 token 之前呼叫（帳號 → 專案 → token）。
 */
export async function recordMembershipActivity(
	trx: Kysely<PlatformSchema>,
	input: Readonly<{ accountId: string; username: string; active: boolean; actor: AuditActor; now: number }>,
): Promise<readonly string[]> {
	const memberships = await trx.selectFrom('project_members').select('project_id').where('account_id', '=', input.accountId).orderBy('project_id').execute()
	const recorded: string[] = []
	for (const { project_id: projectId } of memberships) {
		if (!await lockLiveProject(trx, projectId)) continue
		await recordAudit(trx, {
			actor: input.actor,
			action: input.active ? 'project.member_reactivated' : 'project.member_deactivated',
			scope: 'project',
			projectId,
			target: { kind: 'account', id: input.accountId },
			details: { username: input.username },
		}, input.now)
		// 停用時，他在這個專案的核准一併刪除，恢復後也不會回來（22 §2.1〔推得：D123、D177〕，P0-12）。專案已經鎖住（帳號 → 專案
		// → 變更集）。
		if (!input.active) await deleteMemberApprovals(trx, { projectId, accountId: input.accountId, actor: input.actor, reason: 'account_deactivated' }, input.now)
		recorded.push(projectId)
	}
	return recorded
}
