# 17 審查、決策紀錄與證據

[← 索引](../README.md)

## 1. 沿用 #491 的精簡結果〔#491：已接受，未實作〕

- **Review thread 四種狀態**：`open`、`ready`、`resolved`、`dismissed`。
  - Agent 只能把留言串標成 `ready`。
  - resolve、dismiss、接受 `ready` 只能由人執行。
  - 不再有 submission 紀錄，也不再用 Evidence 擋送審。
- **Decision 只存已定案的紀錄**：寫在 View Spec 的 `decisions` 裡，由人在 resolve 留言串時記錄。
- **正式證據**：每個 View 只要求一組正式渲染組合（Workspace 設定的 Locale、viewport、theme）。

## 2. 新工具的變動〔草案〕

1. **錨點擴充**：原本有 `{viewId, widgetId}`（草圖也適用）和 `{scope:"workspace"}`。新增：
   - `{proposalId, operationIndex?}`
   - `{node: <語意節點參照>}`
   - 想法主題（如果想法獨立成區塊）
2. **草圖的留言**：只有開啟和解決兩種狀態。
3. **證據的 i18n**：Locale 切換交給 renderer 後，截圖本身就是翻譯後的畫面，不再另外存翻譯內容（見 [15 i18n](15-i18n.md)）。
4. **viewport 和主題**：搬進 Design System 後，正式渲染組合改成引用 Design System 定義的值（見 [13 Design System](13-design-system.md)）。

## 3. 待討論

1. Decision 紀錄只能寫在 View Spec。語意節點（例如某條 Rule 為什麼這樣定）也需要決策紀錄嗎？
2. 證據要不要擴充到語意規格？例如 Scenario 對應的 Flow 擷取。
3. Review 留言存在哪裡（見 [open-questions E9](../open-questions.md)）：在變更集的模型下，每則留言都是一次寫入，必須落在某個分支上。對已核准內容的回饋，不應該為了留一句話就開變更集、走一次 merge。

   | 選項 | 優點 | 缺點 |
   | --- | --- | --- |
   | (1) 跟著內容所在的分支 | 和內容一起被審查 | 對已核准內容留言就要開變更集；merge 的 diff 夾雜大量留言 |
   | (2) 存在服務端，不進 Git | 簡單、即時 | 不再是 Git-native；換一台服務或資料目錄遺失就不見；和 D4「一套儲存引擎」衝突 |
   | (3) 存在服務管理的專用 Git ref，例如 `refs/specdesk/reviews` | 仍在 Git 裡、可以 push 和備份；和變更集無關 | 一般 checkout 和平台上看不到；並行寫入要由服務合併，每串留言一個檔案、只新增不修改可以降低衝突 |
