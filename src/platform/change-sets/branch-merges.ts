import type { Kysely, Transaction } from 'kysely'

import type { Diagnostic } from '../../domain/validation'
import { recordProjectOperation, type AuditActor, type AuditEventInput } from '../accounts/audit'
import type { BranchMergesTable, PlatformSchema } from '../database/schema'
import { lockLiveProject } from '../projects/operation-log'
import { ProjectError } from '../projects/service'

/**
 * 分支合併和建立長期分支的錯誤、合併前限制的診斷碼，以及分支合併正要推的 merge commit 的紀錄（P0-14；23 §5.1，22 §3；D83、
 * D180、D183、D220）。流程在 `src/server/projects/branch-merges.ts`。
 *
 * **合併前的限制**（22 §3「分支合併」那一欄，第 0 階段生效的部分，D187）：每一項沒通過的檢查都是一個診斷碼，一次全部回傳
 * （`branch_merge.restrictions`）：
 *
 * | 診斷碼 | 檢查 |
 * | --- | --- |
 * | `branch_merge.same_branch` | 來源和目的不是同一條（23 §5.1〔推得：D83〕） |
 * | `branch_merge.not_long_lived` | 來源和目的都是長期分支（以專案預設分支上的版本為準，D166） |
 * | `branch_merge.direction` | `branchMerges` 允許這個方向（以目的分支上的版本為準，D28、D83、D166） |
 * | `branch_merge.source_missing`、`branch_merge.target_missing` | 兩條分支在遠端都存在（最近一次 fetch） |
 * | `branch_merge.unrelated` | 兩條分支有共同的祖先 |
 * | `branch_merge.source_schema`、`branch_merge.target_schema` | 兩邊的 Workspace 都是目前的 schema 版本（22 §3：兩邊都要，D62） |
 * | `branch_merge.source_unreadable`、`branch_merge.target_unreadable` | 兩邊的 Workspace 設定讀得到、合法（判斷方向用）；目的分支上的讀不到或不合法時用它最後一份有效設定（D225），從來沒有讀到有效設定時才擋下 |
 * | `branch_merge.outside_conflict` | Workspace 以外的檔案照 Git 的 merge 沒有衝突（D220） |
 * | `branch_merge.invalid_result` | merge 之後的結果通過驗證（22 §3）：Workspace 設定，加上衍生索引的驗證（P1-04，`src/platform/derived-index/validate.ts`）；後面接每一筆 `error` 等級的診斷 |
 *
 * 權限（`branch.merge`）、專案狀態（正常、認證沒有失效、沒有封存）各自丟出原本的錯誤（`auth.scope_denied`、`project.*`）。
 */

export type BranchMergeErrorCode
	/** Agent token 不能執行分支合併或建立長期分支（22 §1.1、§1.2）。 */
	= | 'branch_merge.agent_token'
	/** 輸入不對（分支名稱不合法）。 */
		| 'branch_merge.invalid_input'
	/** 合併前的限制沒有通過（`diagnostics` 是每一項的診斷碼）。 */
		| 'branch_merge.restrictions'
	/** 來源已經都在目的分支裡，沒有東西可以合併（不產生空的 merge commit）。 */
		| 'branch_merge.up_to_date'
	/** 來源分支已經不是請求帶的 `expectedSourceCommit`。 */
		| 'branch_merge.source_moved'
	/** 同一組來源和目的已經有開啟中的合併變更集（23 §5.1〔推得：D83、D182〕），`changeSetId` 指向它。 */
		| 'branch_merge.merge_change_set_open'
	/** push 因為權限或分支保護被拒絕（D183、D24）：不重試，回傳設定指引。 */
		| 'branch_merge.push_rejected'
	/** 目的分支一直有人推新的 commit，重試到上限（D183）。 */
		| 'branch_merge.target_moving'
	/** push 確定沒有落地、可以再試（例如 ref 暫時鎖住）。 */
		| 'branch_merge.push_failed'
	/** 結果不明（連線中斷、重推被拒絕）：紀錄留著，之後的 fetch 照遠端 Git 確定（〔推得：D183〕）。 */
		| 'branch_merge.result_unknown'
	/** merge 前的 fetch 失敗（23 §2 第 6 點）。 */
		| 'branch_merge.fetch_failed'
	/** 專案正在封存或服務正在關閉，不接受新的 merge（D185）。 */
		| 'branch_merge.stopped'
	/** 建立長期分支：輸入不對（名稱不合法、沒有指定來源）。 */
		| 'branch.invalid_input'
	/** 新分支的名稱不符合長期分支的樣式（23 §5.1〔推得：D83〕）。 */
		| 'branch.not_long_lived'
	/** 來源分支不是長期分支（23 §5.1：從長期分支或 tag 建立）。 */
		| 'branch.source_not_long_lived'
	/** 來源分支或 tag 不存在。 */
		| 'branch.source_missing'
	/** tag 指到的 commit 不在任何長期分支的歷史裡（23 §5.1〔推得：D83〕：長期分支的內容都經過核准）。 */
		| 'branch.tag_unreachable'
	/** 分支已經存在（23 §5.1〔推得：D83〕）。 */
		| 'branch.exists'
	/** 名稱和既有的分支衝突（已經有 `a` 時不能建立 `a/b`，反過來也一樣）。 */
		| 'branch.name_conflict'
	/** push 被權限或分支保護拒絕。 */
		| 'branch.push_rejected'
	/** push 失敗（連線、暫時的拒絕），沒有建立；可以再試。 */
		| 'branch.push_failed'
	/** 分支合併影響到的主張還沒算完（D499）：和變更集的 `merge.checks_pending` 相同。 */
		| 'branch_merge.checks_pending'
	/** 分支合併影響到的主張算過、沒有結果（D499）：和 `merge.checks_unavailable` 相同。 */
		| 'branch_merge.checks_unavailable'

export const BRANCH_MERGE_ERROR_HTTP_STATUS: Readonly<Record<BranchMergeErrorCode, number>> = Object.freeze({
	'branch_merge.agent_token': 403,
	'branch_merge.invalid_input': 400,
	'branch_merge.restrictions': 409,
	'branch_merge.up_to_date': 409,
	'branch_merge.source_moved': 409,
	'branch_merge.merge_change_set_open': 409,
	'branch_merge.push_rejected': 409,
	'branch_merge.target_moving': 409,
	'branch_merge.push_failed': 502,
	'branch_merge.result_unknown': 409,
	'branch_merge.fetch_failed': 502,
	'branch_merge.stopped': 409,
	'branch_merge.checks_pending': 409,
	'branch_merge.checks_unavailable': 409,
	'branch.invalid_input': 400,
	'branch.not_long_lived': 409,
	'branch.source_not_long_lived': 409,
	'branch.source_missing': 409,
	'branch.tag_unreachable': 409,
	'branch.exists': 409,
	'branch.name_conflict': 409,
	'branch.push_rejected': 409,
	'branch.push_failed': 502,
})

export class BranchMergeError extends Error {
	readonly code: BranchMergeErrorCode
	readonly diagnostics: readonly Diagnostic[]
	/** push 或 fetch 失敗的分類（D205：只帶分類，不帶 git 的輸出）。 */
	readonly failure: string | undefined
	/** `branch_merge.merge_change_set_open`：開啟中的合併變更集。 */
	readonly changeSetId: string | undefined
	/** `branch_merge.result_unknown`：結果還不明的那一次分支合併記下的來源 commit。 */
	readonly recordedSourceCommit: string | undefined
	/** `branch_merge.checks_pending`：還剩幾個主張沒算完。 */
	readonly checksPending: Readonly<{ remaining: number }> | undefined
	/** 沒算完的主張（只在服務裡用，不回傳）：很快就會算完時等一下再試，不必讓人再按一次。 */
	readonly waitFor: readonly string[]

	constructor(code: BranchMergeErrorCode, message: string, options: Readonly<{ diagnostics?: readonly Diagnostic[]; failure?: string; changeSetId?: string; recordedSourceCommit?: string; checksPending?: Readonly<{ remaining: number }>; waitFor?: readonly string[] }> = {}) {
		super(message)
		this.name = 'BranchMergeError'
		this.code = code
		this.diagnostics = options.diagnostics ?? []
		this.failure = options.failure
		this.changeSetId = options.changeSetId
		this.recordedSourceCommit = options.recordedSourceCommit
		this.checksPending = options.checksPending
		this.waitFor = options.waitFor ?? []
	}
}

export const BRANCH_MERGE_STATES = Object.freeze(['pending', 'merged', 'refused'] as const)
export type BranchMergeState = typeof BRANCH_MERGE_STATES[number]

export type BranchMergeRecord = Readonly<{
	id: string
	projectId: string
	sourceBranch: string
	targetBranch: string
	sourceCommit: string
	baseCommit: string
	mergeCommit: string
	state: BranchMergeState
	mergedBy: string
	createdAt: number
	settledAt: number | null
}>

function recordOf(row: BranchMergesTable): BranchMergeRecord {
	return Object.freeze({
		id: row.id,
		projectId: row.project_id,
		sourceBranch: row.source_branch,
		targetBranch: row.target_branch,
		sourceCommit: row.source_commit,
		baseCommit: row.base_commit,
		mergeCommit: row.merge_commit,
		state: (BRANCH_MERGE_STATES as readonly string[]).includes(row.state) ? row.state as BranchMergeState : 'refused',
		mergedBy: row.merged_by,
		createdAt: Number(row.created_at),
		settledAt: row.settled_at === null ? null : Number(row.settled_at),
	})
}

/**
 * 分支合併正要推的 merge commit（〔推得：D183〕，比照變更集的 `merge_pending_*`）：push 之前記下，以遠端是否含有這個 commit 為準。
 * 每個改變狀態的方法都在同一個交易裡先鎖專案那一列（上鎖順序：帳號 → 專案 → 變更集 → token，`operation-log.ts`），再寫操作紀錄。
 */
export class BranchMergeStore {
	readonly #db: Kysely<PlatformSchema>
	readonly #now: () => number

	constructor(options: Readonly<{ db: Kysely<PlatformSchema>; now?: () => number }>) {
		this.#db = options.db
		this.#now = options.now ?? Date.now
	}

	#transaction<T>(run: (trx: Transaction<PlatformSchema>) => Promise<T>): Promise<T> {
		return this.#db.transaction().execute(run)
	}

	async #lockProject(trx: Kysely<PlatformSchema>, projectId: string): Promise<void> {
		if (!await lockLiveProject(trx, projectId)) throw new ProjectError('project.not_found', 'No such project, or you are not a member of it.')
	}

	/** 結果還沒確定的分支合併（每個目的分支最多一筆有意義：push 帶租約）。 */
	async pending(projectId: string): Promise<readonly BranchMergeRecord[]> {
		return (await this.#db.selectFrom('branch_merges').selectAll().where('project_id', '=', projectId).where('state', '=', 'pending').orderBy('id').execute()).map(recordOf)
	}

	async projectsWithPending(): Promise<readonly string[]> {
		return (await this.#db.selectFrom('branch_merges').select('project_id').where('state', '=', 'pending').groupBy('project_id').execute()).map(row => row.project_id)
	}

	async get(projectId: string, id: string): Promise<BranchMergeRecord | undefined> {
		const row = await this.#db.selectFrom('branch_merges').selectAll().where('project_id', '=', projectId).where('id', '=', id).executeTakeFirst()
		return row ? recordOf(row) : undefined
	}

	/** push 之前記下要推的 merge commit。 */
	async recordPending(input: Readonly<{ id: string; projectId: string; sourceBranch: string; targetBranch: string; sourceCommit: string; baseCommit: string; mergeCommit: string; mergedBy: string }>): Promise<BranchMergeRecord> {
		const now = this.#now()
		return this.#transaction(async (trx) => {
			await this.#lockProject(trx, input.projectId)
			await trx.insertInto('branch_merges').values({ id: input.id, project_id: input.projectId, source_branch: input.sourceBranch, target_branch: input.targetBranch, source_commit: input.sourceCommit, base_commit: input.baseCommit, merge_commit: input.mergeCommit, state: 'pending', merged_by: input.mergedBy, created_at: now, settled_at: null }).execute()
			return recordOf((await trx.selectFrom('branch_merges').selectAll().where('id', '=', input.id).executeTakeFirst())!)
		})
	}

	/**
	 * 結算一筆紀錄：`merged`（遠端含有這個 commit）或 `refused`（確定沒有落地）。紀錄已經不是 pending 時什麼都不做，回傳 undefined
	 * （同一個結果不會記兩次）。`action` 是操作紀錄的事件。
	 */
	async settle(projectId: string, id: string, state: 'merged' | 'refused', action: 'branch_merge.merged' | 'branch_merge.refused' | 'branch_merge.pending_cleared', details: AuditEventInput['details'], actor: AuditActor): Promise<BranchMergeRecord | undefined> {
		const now = this.#now()
		return this.#transaction(async (trx) => {
			await this.#lockProject(trx, projectId)
			const updated = await trx.updateTable('branch_merges').set({ state, settled_at: now }).where('project_id', '=', projectId).where('id', '=', id).where('state', '=', 'pending').executeTakeFirst()
			if (Number(updated.numUpdatedRows) === 0) return undefined
			const record = recordOf((await trx.selectFrom('branch_merges').selectAll().where('id', '=', id).executeTakeFirst())!)
			await recordProjectOperation(trx, { actor, action, projectId, target: { kind: 'branch_merge', id }, details: { sourceBranch: record.sourceBranch, targetBranch: record.targetBranch, sourceCommit: record.sourceCommit, mergeCommit: record.mergeCommit, ...details } }, now)
			return record
		})
	}

	/** 不改變狀態的操作紀錄（結果不明、合併前限制擋下、建立長期分支）。 */
	async audit(projectId: string, input: Readonly<{ action: 'branch_merge.unconfirmed' | 'branch_merge.refused' | 'branch.created'; target: Readonly<{ kind: string; id: string }>; details: AuditEventInput['details'] }>, actor: AuditActor): Promise<void> {
		const now = this.#now()
		await this.#transaction(async (trx) => {
			await this.#lockProject(trx, projectId)
			await recordProjectOperation(trx, { actor, action: input.action, projectId, target: input.target, ...(input.details ? { details: input.details } : {}) }, now)
		})
	}
}

/** 刪除專案時刪掉它的分支合併紀錄（29 §7）。 */
export async function deleteProjectBranchMergeRows(trx: Kysely<PlatformSchema>, projectId: string): Promise<void> {
	await trx.deleteFrom('branch_merges').where('project_id', '=', projectId).execute()
}
