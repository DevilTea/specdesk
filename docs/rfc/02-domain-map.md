# 02 區塊地圖

[← 索引](README.md)

每個區塊都要回答四件事：**管理什麼內容**、**誰是權威來源**、**有什麼生命週期**、**依賴哪些區塊**。下表是草案總覽，細節見各章。

所有區塊的寫入都發生在變更集裡，經過核准並 merge 才成為權威（D21、D22，見 [23 Git](cross-cutting/23-git-team-server.md)）。各區塊共用的機制不算區塊：Partition、Asset 和 Workspace 設定（[20](cross-cutting/20-storage-identity.md)）、Review 和決策紀錄（[27](cross-cutting/27-review.md)）、關聯（[21](cross-cutting/21-relations.md)）。

對外介面只有 MCP 和 API；Workspace 的檔案是 specdesk 的內部格式（D54）。

## 1. 總覽〔草案〕

specdesk 分成核心和選配模組（D46）。「模組」欄標示每個區塊屬於哪一個；沒啟用的模組不顯示畫面、不列 MCP 工具、不進交接，相關關卡也不適用。

**啟用、依賴和停用**〔共識，2026-11-19，D82〕：

- **預設**：初始化時只啟用核心。設定精靈（D56 第 2 步）提供常見組合讓人快速選擇，例如「有畫面的產品」是 UI 加 i18n，「library」是核心加 API。
- **依賴**：模組之間沒有硬性依賴。部分規則要兩個模組同時啟用才適用，例如正式 View 的 i18n 欄位必須用 key（D49）需要 UI 加 i18n；Partition 的 Design System 欄位需要 UI，字典欄位需要 i18n。
- **停用**：
  - 停用是一次配置變更，要核准並 merge（D56）。
  - 資料保留不刪，但隱藏、唯讀；MCP 不列出對應的工具，驗證也不檢查那個模組。
  - 從其他資源指向停用模組的關聯（例如 Rule 的 `governedBy` 指向 API 契約）保留，標示「模組已停用」，不算失效的關聯。
  - 重新啟用就恢復原狀。
  - 清除停用模組的資料（軟刪除它的所有資源）第一版不做。

| 區塊 | 模組 | 管理的內容 | 權威來源 | 生命週期 | 依賴 |
| --- | --- | --- | --- | --- | --- |
| [想法與主題](domains/10-ideas.md) | 核心 | 主題：粗略想法、user story 草稿、參考資料；待確認問題用 Review thread（D64、D65） | 非權威 | 進行中 → 已封存 | — |
| [語意規格](domains/11-semantic-spec.md) | 核心 | Story、Feature、Rule、Scenario、Contract、Clause | 新工具（重用 spec-tool 模型） | 草稿 → 已核准（merge 進目標分支） | 想法 |
| [線框草圖](domains/12-wireframes.md) | UI | Agent 畫的低保真草圖 | 非權威 | 草圖 → 選定／放棄 → 轉正 | 想法、語意規格（參照） |
| [Design System](domains/13-design-system.md) | UI | Design System 套件：DESIGN.md、tokens、widgets、主題、viewport（D33） | Design System 套件本身；specdesk 只讀取、驗證和瀏覽（D30、D33） | 建立中 → 可用 → 演進 | — |
| [正式 UI 規格](domains/14-ui-spec.md) | UI | View、Variant、Flow、渲染證據 | 新工具（證據是衍生資料） | 正式 → 審查 → 已核准 | Design System、語意規格、i18n |
| [i18n](domains/15-i18n.md) | i18n | 具名字典：`Record<字典, Record<locale, Record<key, text>>>`；每個 Partition 最多指定一份，可以共用（D51、D53） | specdesk（第一階段只有由 specdesk 管理的字典，D45） | 隨變更集 merge | 無；搭配 UI 模組時，key 由 View 使用、由 renderer 翻譯 |
| [API 契約](domains/16-api-contract.md) | API | OpenAPI 文件 | OpenAPI 檔 | 草稿 → 已核准 | — |
| [交接](domains/18-handoff.md) | 核心 | Implementation Context、Issue 草稿 | 衍生 | 每次產生 | 所有權威區塊 |
| [測試案例](domains/19-test-cases.md) | 測試案例 | 測試案例：引用 Flow、API operation、Scenario 的步驟，加上 `verifies` 和範例資料；只提供測試依據，不管執行結果（D90、D92） | specdesk | 隨變更集 merge | 語意規格；UI、API（參照，選用） |
| [範例資料](domains/19-test-cases.md) | 核心 | 具名的 JSON 資料集，被 Scenario、API operation、Variant、測試案例引用（D91） | specdesk | 隨變更集 merge | — |

## 2. 依賴方向〔草案〕

```text
           想法 ──► 語意規格 ◄──────────────┐   ◄── verifies ── 測試案例
             │         ▲                    │
             ▼         │ 參照               │
           線框草圖 ────┘                    │
             │ 轉正                         │ realizes / illustrates
             ▼                              │
Design System ──► 正式 UI 規格 ──────────────┘
     │                 │ invokes
     │ renderer        ▼
     └──► i18n       API 契約 ◄── governedBy ── 語意規格

Review（跨區塊，見 27）：可以錨定在任何區塊
變更集（跨區塊，見 23）：所有區塊的寫入都發生在變更集裡
交接：從語意規格或 UI 規格出發，沿關聯讀取所有區塊
```

## 3. 不由我們管理的東西〔共識：交接文件；2026-11-19 依 D20、D22 修訂〕

| 內容 | 由誰管 |
| --- | --- |
| 版本歷史的儲存 | Git。分支、merge 和核准建立在 Git 上，但由 specdesk 執行（見 [23 Git](cross-cutting/23-git-team-server.md)） |
| 工作分配、進度、CI | GitHub／GitLab |
| 產品的實作程式碼 | 產品的 repo，由人指揮的 Developer Agent 撰寫，走平台的 PR／MR |
| i18n 的 runtime 實作 | renderer 選用的 i18n 框架（D15），見 [15-i18n.md](domains/15-i18n.md) |

## 4. 待討論

- ~~i18n 字典到底由誰管~~：由 specdesk 管理（D45、D53），見 [15-i18n.md](domains/15-i18n.md)。
- ~~viewport 和主題要從 Workspace 設定搬進 Design System 嗎~~：定義放進 Design System 套件，由各 Partition 選用（D33、D52），見 [13-design-system.md](domains/13-design-system.md)。
- ~~想法草稿和線框草圖要不要合成同一個區塊~~：不合併（D64），見 [10-ideas.md](domains/10-ideas.md)。
