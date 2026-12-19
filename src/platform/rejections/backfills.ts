import type { RejectionBackfill } from './counts'

/**
 * 從轉移紀錄回填的被拒次數（D456 (3)、D462）：`docs/plan/spec-migration-record.md` §4.1 逐筆記的被拒寫入和 merge 被拒。
 * 用 `specdesk project rejections backfill <slug> <名稱>` 回填到那個專案（先用 `--dry-run` 看會加什麼）；同一份只回填一次，
 * 記進平台 audit log（`counts.ts` 的 `applyBackfill`）。
 *
 * 照計數表的形狀（頂層代碼，加上和它不同的診斷碼）：
 * - 寫入被拒 4 次：`semantic.revision_conflict` 2 次（12:58:33 的診斷碼是 `semantic.expected_revision_required`；14:27:35 的診斷碼就是
 *   `semantic.revision_conflict`，不另外算）；`semantic.invalid_node` 2 次，17:10:13 的診斷碼 `semantic.step_value_invalid`、23:47:39 的
 *   `semantic.expression_invalid`。紀錄在 17:10:13 只寫了診斷碼；它的頂層代碼照服務的寫法推：例子表步驟的佔位檢查
 *   （`examples.ts` 的 `validateStepValues`）屬於節點的檢查，整批以 `semantic.invalid_node` 拒絕。23:47:39 括號裡的 `SHAPE_INVALID`
 *   在診斷的訊息裡，不是診斷碼，不算。
 * - merge 被拒 2 次：`merge.restrictions`（16:57:37、23:11:56）。診斷碼照推 17:10:13 頂層代碼的同一個標準（紀錄寫出的原因對到服務
 *   唯一會回的診斷碼才填）：16:57:37 是 Story 檔案和目標分支衝突，合併前限制的 `merge.conflicts`（`projects/merge.ts`）；23:11:56 是
 *   受影響的 Rule 不在任何影響確認串裡，`merge.impact_confirmations`（`projects/reviews.ts`）。同一次被拒可能還有紀錄沒寫的其他限制
 *   （例如核准），那些不填。
 * - 刻意的試寫（2026-12-17 13:30:43–13:30:59 的 3 次）不回填（D462 (2)）。
 * - 日期是 UTC（紀錄的時間都是 UTC）。
 */
export const REJECTION_BACKFILLS: readonly RejectionBackfill[] = Object.freeze([
	Object.freeze({
		id: 'spec-migration-2026-12-17',
		description: 'Rejected writes and merges recorded while the RFC moved into specdesk-spec (the migration record spec-migration-record.md §4.1, D456 (3), D462); the 3 deliberate tries are left out.',
		rows: Object.freeze([
			Object.freeze({ date: '2026-12-17', code: 'semantic.revision_conflict', count: 2, details: Object.freeze({ 'semantic.expected_revision_required': 1 }) }),
			Object.freeze({ date: '2026-12-17', code: 'semantic.invalid_node', count: 2, details: Object.freeze({ 'semantic.step_value_invalid': 1, 'semantic.expression_invalid': 1 }) }),
			Object.freeze({ date: '2026-12-17', code: 'merge.restrictions', count: 2, details: Object.freeze({ 'merge.conflicts': 1, 'merge.impact_confirmations': 1 }) }),
		]),
	}),
])

export function findRejectionBackfill(id: string): RejectionBackfill | undefined {
	return REJECTION_BACKFILLS.find(backfill => backfill.id === id)
}
