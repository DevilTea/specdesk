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
