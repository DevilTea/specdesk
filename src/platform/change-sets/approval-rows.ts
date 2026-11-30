import type { Kysely } from 'kysely'

import { recordProjectOperation, type AuditActor } from '../accounts/audit'
import type { PlatformSchema } from '../database/schema'

/**
 * 核准那幾列的共用寫法（P0-12），給變更集的資料（`store.ts`）在它自己的交易裡用；核准本身的規則在 `approvals.ts`。
 * 分成獨立的模組，`store.ts` 和 `approvals.ts` 才不會互相引用。
 */

/** 讓核准全部作廢的原因（D124、D182）。 */
export type ApprovalInvalidationReason
	/** 內容寫入（包括解衝突、採用目標分支的版本）。 */
	= | 'written'
	/** Git 和資料庫不一致時照 Git 補齊（當成一次沒有記到的寫入）。 */
		| 'recovered'
	/** 資料目錄遺失之後從備份重建、或內容丟失（一律回到草稿，D184、D208）。 */
		| 'rebuilt'
	/** 改目標（23 §3 第 6 點）。 */
		| 'retargeted'
	/** 核准人被移出專案、帳號被停用（{@link deleteMemberApprovals}）。 */
		| 'member_removed'
		| 'account_deactivated'

/**
 * 寫入序號或目標世代剛在同一個交易裡改變（呼叫端已經鎖住專案和變更集那一列）：刪掉這個變更集的核准，記一筆
 * `change_set.approvals_invalidated`（22 §2.1：核准之後又寫入，已經給出的核准全部作廢；23 §3 第 8 點）。沒有核准時什麼都
 * 不記。回傳作廢了幾份。
 *
 * 核准帶的寫入序號和目標世代本來就要和目前的相同才算（`approvals.ts` 的 `evaluateApprovals`），這裡刪掉是讓資料庫只留
 * 進行中、還有效的核准，並在操作紀錄留下作廢的經過（22 §4）。
 */
export async function invalidateApprovals(
	trx: Kysely<PlatformSchema>,
	input: Readonly<{ projectId: string; changeSetId: string; actor: AuditActor; reason: ApprovalInvalidationReason; sequence: number; targetGeneration: number }>,
	now: number,
): Promise<number> {
	const rows = await trx.selectFrom('change_set_approvals').select(['id', 'account_id']).where('change_set_id', '=', input.changeSetId).orderBy('created_at').orderBy('id').execute()
	if (rows.length === 0) return 0
	const ids = rows.map(row => row.id)
	await trx.deleteFrom('change_set_approval_roles').where('approval_id', 'in', ids).execute()
	await trx.deleteFrom('change_set_approvals').where('id', 'in', ids).execute()
	await recordProjectOperation(trx, {
		actor: input.actor,
		action: 'change_set.approvals_invalidated',
		projectId: input.projectId,
		target: { kind: 'change_set', id: input.changeSetId },
		details: { reason: input.reason, approvers: rows.map(row => row.account_id), approvalIds: ids, sequence: input.sequence, targetGeneration: input.targetGeneration },
	}, now)
	return rows.length
}

/** join 查詢裡的欄位（寫成常數，免得 i18n 的檢查把欄位名稱當成診斷碼）。 */
const APPROVAL_PROJECT = 'a.project_id' as const
const APPROVAL_ACCOUNT = 'a.account_id' as const
const APPROVAL_CHANGE_SET = 'a.change_set_id' as const

/**
 * 核准人被移出專案或帳號被停用（呼叫端已經鎖住帳號和專案那一列，照「帳號 → 專案 → 變更集」的順序）：刪掉他在這個專案的
 * 核准，每個變更集記一筆 `change_set.approvals_invalidated`。重新加入或恢復帳號也不會回來，和 token 一樣（22 §2.1
 * 〔推得：D123、D177〕）。核准和撤回的交易都先鎖住專案那一列，所以不會和這裡交錯。回傳刪掉的核准 ID。
 */
export async function deleteMemberApprovals(
	trx: Kysely<PlatformSchema>,
	input: Readonly<{ projectId: string; accountId: string; actor: AuditActor; reason: 'member_removed' | 'account_deactivated' }>,
	now: number,
): Promise<readonly string[]> {
	const rows = await trx.selectFrom('change_set_approvals as a')
		.innerJoin('change_sets as c', 'c.id', 'a.change_set_id')
		.select(['a.id as id', 'a.change_set_id as changeSetId', 'c.write_sequence as sequence', 'c.target_generation as targetGeneration'])
		.where(APPROVAL_PROJECT, '=', input.projectId)
		.where(APPROVAL_ACCOUNT, '=', input.accountId)
		.orderBy(APPROVAL_CHANGE_SET)
		.execute()
	if (rows.length === 0) return []
	const ids = rows.map(row => row.id)
	await trx.deleteFrom('change_set_approval_roles').where('approval_id', 'in', ids).execute()
	await trx.deleteFrom('change_set_approvals').where('id', 'in', ids).execute()
	for (const row of rows) {
		await recordProjectOperation(trx, {
			actor: input.actor,
			action: 'change_set.approvals_invalidated',
			projectId: input.projectId,
			target: { kind: 'change_set', id: row.changeSetId },
			details: { reason: input.reason, approvers: [input.accountId], approvalIds: [row.id], sequence: Number(row.sequence), targetGeneration: Number(row.targetGeneration) },
		}, now)
	}
	return ids
}

/** 刪掉這些變更集的核准（變更集關閉、刪除專案時），不記操作紀錄。 */
export async function deleteApprovalRows(trx: Kysely<PlatformSchema>, changeSetIds: readonly string[]): Promise<void> {
	if (changeSetIds.length === 0) return
	const ids = (await trx.selectFrom('change_set_approvals').select('id').where('change_set_id', 'in', [...changeSetIds]).execute()).map(row => row.id)
	if (ids.length === 0) return
	await trx.deleteFrom('change_set_approval_roles').where('approval_id', 'in', ids).execute()
	await trx.deleteFrom('change_set_approvals').where('id', 'in', ids).execute()
}
