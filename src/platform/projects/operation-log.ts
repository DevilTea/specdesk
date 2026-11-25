import type { Kysely } from 'kysely'

import { recordAudit, type AuditActor } from '../accounts/audit'
import type { PlatformSchema } from '../database/schema'

/**
 * 專案操作紀錄的共用寫法（P0-16、22 §4）：不經過 `ProjectService` 的交易、但要記進專案操作紀錄的地方用（帳號的停用和
 * 恢復、定期 fetch）。這個模組不依賴專案和帳號的服務，兩邊都能在自己的交易裡用。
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
 * 帳號停用或恢復時（29 §2：這個人在所有專案的成員關係一起失效、恢復後回來），在這個人是成員的每個專案記一筆
 * `project.member_deactivated` 或 `project.member_reactivated`。成員關係的資料本身不動（查詢時排除停用中的帳號），
 * 所以專案的成員從操作紀錄才看得出那個人為什麼不見了、專案為什麼變成「沒有人管理」（D187）。
 *
 * 依專案 ID 的順序鎖住專案，而且在撤銷 token 之前呼叫：和專案服務「先鎖專案、再改 token」的順序一致，不會互相等待。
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
		recorded.push(projectId)
	}
	return recorded
}
