# 19 測試案例（選配模組）

[← 索引](../README.md)

## 1. 定位〔共識，2026-11-19，D46、D47〕

- 規格理想上是一切的來源，測試案例管理也應該納入 specdesk。
- 這是選配模組，在 Workspace 設定啟用。
- 本章目前只是草案，細節之後再討論。

## 2. 現況〔實作〕

- uiux 的 `.spec/` 把測試記在 Scenario 的 Gherkin `#` 註解裡：`Test:` 加上檔案、行號和標題（釘在某個 commit），以及 `Status:`。這些註解不是正式資料，spec-tool 不會檢查它們。
- spec-tool 的 `demonstrates` 是規格關係，不是覆蓋率的宣告（見 [21 關聯](../cross-cutting/21-relations.md)）。

## 3. 草案

1. **測試案例是獨立的資源**，存在 Workspace，和其他資源一樣透過變更集寫入。
   - 用新的關係 `verifies` 指向 Rule、Clause 或 Scenario，關聯存在測試案例上（依 21 的原則）。
   - **自動測試**：記錄實作參照，也就是測試檔的路徑和測試名稱。
   - **手動測試**：記錄前置條件、操作步驟和預期結果。
2. **執行結果**：從 CI 匯入 JUnit XML 這類報告。結果是衍生資料，以 commit 為單位保存，和渲染證據一樣不必每次都進 Git。
3. **覆蓋率**：Rule → 測試案例 → 最新結果。
   - Workbench 顯示哪些 Rule 沒有測試、哪些測試最近失敗。
   - 可以作為 G2 的條件之一，是否阻擋由 Workspace 設定決定。
4. **交接**：Implementation Context 列出範圍內的測試案例，讓 Developer Agent 知道要實作或更新哪些測試。

## 4. 待討論

1. **Scenario 和測試案例的關係**：採 BDD 的團隊，一個 Scenario 本身就對應一個自動測試。要讓 Scenario 直接帶實作參照，還是一律另建測試案例？要避免同一件事寫兩次。
2. **手動測試的執行紀錄存在哪裡**：它是人產生的紀錄，量也可能很大。進 Git、存在服務端，還是和 Review 留言用同一種存法（見 [open-questions E9](../open-questions.md)）？
3. **誰記錄手動測試的結果**：D9 規定第一版人只透過留言給回饋。如果由人在 Workbench 記錄「通過／失敗」，就是 D9 的例外，要明確決定。
4. **支援哪些報告格式**：JUnit XML 之外，還要支援哪些？
5. **不穩定的測試**（flaky）要不要特別標示？
