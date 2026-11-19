# 27 審查與決策紀錄

[← 索引](../README.md)

## 1. 定位〔共識，2026-11-19，D32〕

- Review 和決策紀錄是**跨區塊機制**，可以錨定在任何區塊上。原本和渲染證據一起放在 17 章，現在拆開；證據併入 [14 正式 UI 規格](../domains/14-ui-spec.md)。
- D22 之後，「在 Workbench 審查 → 人核准並 merge」是同一條流程：Review thread 負責內容審查，核准並 merge 負責核准（見 [22 核准](22-access-approval.md)、[23 Git](23-git-team-server.md)）。

## 2. 沿用 #491 的精簡結果〔#491：已接受，未實作〕

- **Review thread 四種狀態**：`open`、`ready`、`resolved`、`dismissed`。
  - Agent 只能把留言串標成 `ready`。
  - resolve、dismiss、接受 `ready` 只能由人執行。
  - 不再有 submission 紀錄，也不再用 Evidence 擋送審。
- **Decision 只存已定案的紀錄**：寫在 View Spec 的 `decisions` 裡，由人在 resolve 留言串時記錄。

## 3. 新工具的變動〔草案〕

1. **錨點擴充**：原本有 `{viewId, widgetId}`（草圖也適用）和 `{scope:"workspace"}`。新增：
   - `{proposalId, operationIndex?}`（是否保留 Proposal 見 [open-questions A4](../open-questions.md)）
   - `{node: <語意節點參照>}`
   - 想法主題（如果想法獨立成區塊）
2. **草圖的留言**：只有開啟和解決兩種狀態。
3. **和核准的關係**：範圍內還有開著的阻擋性 Review 時，變更集不能 merge（見 [22 核准](22-access-approval.md) §3）。

## 4. 待討論

1. Decision 紀錄只能寫在 View Spec。語意節點（例如某條 Rule 為什麼這樣定）也需要決策紀錄嗎？
2. **Review 留言存在哪裡**（見 [open-questions E9](../open-questions.md)）：在變更集的模型下，每則留言都是一次寫入，必須落在某個分支上。對已核准內容的回饋，不應該為了留一句話就開變更集、走一次 merge。

   | 選項 | 優點 | 缺點 |
   | --- | --- | --- |
   | (1) 跟著內容所在的分支 | 和內容一起被審查 | 對已核准內容留言就要開變更集；merge 的 diff 夾雜大量留言 |
   | (2) 存在服務端，不進 Git | 簡單、即時 | 不再是 Git-native；換一台服務或資料目錄遺失就不見；和 D4「一套儲存引擎」衝突 |
   | (3) 存在服務管理的專用 Git ref，例如 `refs/specdesk/reviews` | 仍在 Git 裡、可以 push 和備份；和變更集無關 | 一般 checkout 和平台上看不到；並行寫入要由服務合併，每串留言一個檔案、只新增不修改可以降低衝突 |

3. **變更集層級的審查意見**：除了錨定在 widget 或語意節點上的留言，核准人可能想對整個變更集留言（例如「這批改動方向不對」）。要不要新增 `{changeSetId}` 錨點？
