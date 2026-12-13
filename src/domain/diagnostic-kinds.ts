/**
 * readiness 診斷的種類（11 §7.4「診斷的種類」，D265；各診斷的歸屬照 D276）。P1-19 先標在 Lifecycle 的檢查結果上
 * （`src/platform/semantic/lifecycle-check.ts`、`lifecycle-lint.ts`，`validate` 也帶）和「條件事件沒有 condition Rule」（`anchors.ts`）；P1-16 的 `readiness` 依這個欄位分
 * `blocking`、`advisory`。
 *
 * | 值 | 種類 | 意思 | merge | G2 |
 * | --- | --- | --- | --- | --- |
 * | `unfinished` | 未完成 | 作者還沒寫完的地方 | 不擋 | 列進 `advisory` |
 * | `checkIncomplete` | 檢查沒有完成 | 預算用完 | 不擋 | 列進 `advisory` |
 * | `knownContradiction` | 已知矛盾 | 規格自己打架 | 不擋 | 擋正式交付，可以由人豁免 |
 * | `coverageGap` | 覆蓋缺口 | 驗證依據不足 | 不擋 | 由 Workspace 設定決定，預設不擋 |
 * | `information` | 只是資訊，不屬於四種（D276、D296） | — | 不擋 | 不列 |
 *
 * Lifecycle 的建議性診斷（包括 `validate` 回報的）每一筆都有 `kind`：`define()` 的 warning 都是未完成〔推得：D276〕，探索性
 * assertion 的 FAIL 是資訊〔推得：D265、D277〕。決策表（`decision-table-check.ts`）和 `eventPath`（`event-path.ts`）的建議性診斷
 * 也都有 `kind`（W-03h1，歸屬照 D276）。
 */
export const DIAGNOSTIC_KINDS = Object.freeze(['unfinished', 'checkIncomplete', 'knownContradiction', 'coverageGap', 'information'] as const)

export type DiagnosticKind = typeof DIAGNOSTIC_KINDS[number]
