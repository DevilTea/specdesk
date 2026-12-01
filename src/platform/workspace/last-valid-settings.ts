import type { Kysely } from 'kysely'

import type { PlatformSchema } from '../database/schema'
import { lockLiveProject } from '../projects/operation-log'

/**
 * 每個分支最後一份有效的 Workspace 設定的紀錄（D225、23 §2）。什麼時候記、什麼時候用由 `src/server/projects/workspace-settings.ts`
 * 決定；這裡只負責存取。
 *
 * - 一個專案的一個分支一列，記設定的 JSON、讀到它的 commit 和第一次讀到這個 commit 的時間。
 * - 「最後一份」是最新讀到的那一份，不是最嚴格的那一份：寫入一律蓋掉舊的（呼叫端保證寫入的順序跟著讀的順序）。
 * - 存在平台資料庫：用 PostgreSQL 時資料目錄遺失也還在；用 SQLite 時跟著資料目錄遺失，之後讀到有效設定時重新記下。
 */

export type LastValidSettingsRecord = Readonly<{
	projectId: string
	branch: string
	commit: string
	/** 存進去的設定（JSON 解析後、還沒有重新驗證）。 */
	settings: unknown
	recordedAt: number
}>

export class LastValidSettingsStore {
	readonly #db: Kysely<PlatformSchema>
	readonly #now: () => number

	constructor(options: Readonly<{ db: Kysely<PlatformSchema>; now?: () => number }>) {
		this.#db = options.db
		this.#now = options.now ?? Date.now
	}

	async get(projectId: string, branch: string): Promise<LastValidSettingsRecord | undefined> {
		const row = await this.#db.selectFrom('workspace_last_valid_settings').selectAll().where('project_id', '=', projectId).where('branch', '=', branch).executeTakeFirst()
		if (!row) return undefined
		let settings: unknown
		try { settings = JSON.parse(row.settings) as unknown }
		catch { settings = undefined }
		return Object.freeze({ projectId: row.project_id, branch: row.branch, commit: row.commit_id, settings, recordedAt: Number(row.recorded_at) })
	}

	/** 有紀錄的分支和 commit（fetch 之後比對遠端的分支：哪些要刪、哪些長期分支的最新 commit 還沒記）。 */
	async branches(projectId: string): Promise<readonly Readonly<{ branch: string; commit: string }>[]> {
		return (await this.#db.selectFrom('workspace_last_valid_settings').select(['branch', 'commit_id']).where('project_id', '=', projectId).orderBy('branch').execute())
			.map(row => ({ branch: row.branch, commit: row.commit_id }))
	}

	/**
	 * 記下 `branch` 在 `commit` 上的有效設定，取代原本的紀錄。紀錄已經是同一個 commit 時不寫（`recorded_at` 留在第一次讀到的時間）。
	 * 專案不存在或正在刪除時不記，回傳 false。
	 */
	async record(projectId: string, branch: string, commit: string, settings: unknown): Promise<boolean> {
		const existing = await this.#db.selectFrom('workspace_last_valid_settings').select('commit_id').where('project_id', '=', projectId).where('branch', '=', branch).executeTakeFirst()
		if (existing?.commit_id === commit) return true
		const now = this.#now()
		const json = JSON.stringify(settings)
		return this.#db.transaction().execute(async (trx) => {
			// 鎖住專案那一列（和刪除專案的交易依序執行）：刪除之後不會再記，也不會因為外鍵失敗。
			if (!await lockLiveProject(trx, projectId)) return false
			await trx.insertInto('workspace_last_valid_settings')
				.values({ project_id: projectId, branch, commit_id: commit, settings: json, recorded_at: now })
				.onConflict(conflict => conflict.columns(['project_id', 'branch']).doUpdateSet({ commit_id: commit, settings: json, recorded_at: now }))
				.execute()
			return true
		})
	}

	/**
	 * 刪掉一個分支的紀錄（遠端已經沒有的分支）。一次一個分支：呼叫端在那個分支的鎖裡確認它不在了才刪，也不必把所有分支名稱放進
	 * 同一個 SQL 條件（分支很多時超過參數上限）。
	 */
	async forget(projectId: string, branch: string): Promise<void> {
		await this.#db.deleteFrom('workspace_last_valid_settings').where('project_id', '=', projectId).where('branch', '=', branch).execute()
	}
}

/** 刪除專案時刪掉它的最後一份有效設定（29 §7，`lifecycle.ts` 的 `deleteTables`）。 */
export async function deleteProjectLastValidSettingsRows(trx: Kysely<PlatformSchema>, projectId: string): Promise<void> {
	await trx.deleteFrom('workspace_last_valid_settings').where('project_id', '=', projectId).execute()
}
