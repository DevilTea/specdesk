# 02 區塊地圖

[← 索引](README.md)

每個區塊都要回答四件事：**管理什麼內容**、**誰是權威來源**、**有什麼生命週期**、**依賴哪些區塊**。分層見 §1，總覽見 §2，細節見各章。

所有區塊的寫入都發生在變更集裡，經過核准並 merge 才成為權威（D21、D22，見 [23 Git](cross-cutting/23-git-team-server.md)）。各區塊共用的機制不算區塊：~~Partition、~~Asset 和 Workspace 設定（[20](cross-cutting/20-storage-identity.md)）、Review 和決策紀錄（[27](cross-cutting/27-review.md)）、關聯（[21](cross-cutting/21-relations.md)）。（2026-12-19 由 D475 修訂：Partition 不再是核心概念；前後台的 UI 分組改成 UI 模組的應用，見 [14](domains/14-ui-spec.md) §2。）

對外介面只有 MCP 和 API；Workspace 的檔案是 specdesk 的內部格式（D54）。

## 1. 分層〔共識：D138〕

區塊依照「回答什麼問題」分層。上層不重寫下層已經寫過的事，改用關聯引用（D95、D103）。

| 層 | 負責什麼 | 不寫什麼 | 資源 | 模組 | 預設撰寫 | 預設核准 |
| --- | --- | --- | --- | --- | --- | --- |
| 0 意圖 | 為什麼做、想做什麼；粗略、可以丟棄 | 已經確定的行為（寫進第 1 層） | 主題、待確認問題（留言串） | 核心 | PM | 預設不需要（D143） |
| 1 行為 | 不論介面怎麼呈現都必須成立的行為和約束，以及跨多個 View 的產品 UI 要求 | 畫面細節、API 的 schema、實作方式（[11](domains/11-semantic-spec.md) §5） | Story、Feature、Rule、Scenario、~~Contract、Clause~~、名詞（D321、D336）、操作（D463）；選用的 Lifecycle（D231） | 核心 | PM；UX（UI 層級的 Rule）；後端（~~`governedBy`~~ 錨在操作上的 Rule，2026-12-18 由 D463 修訂）；QA（Scenario） | PM |
| 2 介面：UI | 畫面結構、狀態、只屬於某個 View 的呈現、使用者旅程 | 已經有 Rule 的行為（用 `realizes` 引用）；整套視覺政策 | 草圖、View、Variant、Flow | UI | UX | UX、前端；草圖預設不需要（D143） |
| 2 介面：API | HTTP 介面的形狀 | schema 表達不了的 HTTP 行為約束（屬於 OpenAPI 表達不了的外部契約，寫成 ~~Clause~~ Rule，~~用 `governedBy` 指向 operation~~ 錨在語意操作上，API operation 指向它實現的語意操作，D141、D260、D336；2026-12-18 由 D463 修訂） | OpenAPI 文件 | API | 前端、後端 | 前端、後端 |
| 2 介面：文案 | 畫面上的文字 | 翻譯怎麼執行（交給 renderer） | 字典 | i18n | UX | UX、前端 |
| 基礎 | 元件、tokens、主題、整套視覺政策、widget 共通的語意 | 只屬於某個畫面的事 | Design System 套件（在 specdesk 之外產製） | UI | UX（上傳） | UX |
| 共用 | 被各層引用的具名資料 | mock 的行為 | 範例資料 | 核心 | 前端、後端、QA | 後端、QA |
| 3 驗證依據 | 需要把多個步驟串起來的測試 | 執行結果 | 測試案例 | 測試案例 | QA | QA |
| 衍生 | 交接、渲染證據、Impact、覆蓋率 | — | 不存，由 specdesk 計算 | — | — | — |

- 「撰寫」都是人指揮自己的 Agent 透過 MCP 寫入（D9）；Design System 套件也可以由人在 Workbench 上傳。
- 「預設撰寫」「預設核准」來自平台的職責模板（[22](cross-cutting/22-access-approval.md) §1.1、§2.1，D139、D143、D146），各專案可以修改。
- 關聯存在來源資源上（D95），所以寫一個關聯需要來源資源那一類的撰寫權限：例如 `realizes` 存在 View 上，需要 `ui.write`；`governedBy` 存在 Rule~~、Clause~~ 上，需要 `semantic.write`（2026-12-18 由 D463 修訂：`governedBy` 拿掉；錨在語意操作上的 Rule 存在 Rule 上，需要 `semantic.write`）。
- **操作**〔共識：D463〕：第 1 層加一種語意節點「操作」，一個操作一個檔案，不屬於 Feature：寫呼叫時帶的參數、有順序的結果、各結果改了哪些名詞和觸發哪些 Lifecycle 事件；條件、權限、改了什麼寫成錨在操作上的 Rule。語意操作是權威，第 2 層的 API operation、Flow 的轉場、View 的動作和 Variant 用結構性引用指向它（[11](domains/11-semantic-spec.md) §2「操作」、[16](domains/16-api-contract.md)、[14](domains/14-ui-spec.md)）。關係剩七種（[21](cross-cutting/21-relations.md) §3）。

### 1.1 三種描述步驟的資源〔共識：D140〕

| 資源 | 寫什麼 | 和介面的關係 |
| --- | --- | --- |
| Scenario | 規則在什麼情境下成立：Given、When、Then | 無關；換一套畫面或 API 也成立 |
| Flow | 使用者在畫面上怎麼走：步驟和轉場 | 綁在 View 和 widget 事件上；用 `illustrates` 對應 Scenario |
| 測試案例 | 把 Flow、API operation 和文字步驟串成一條要測的路徑 | 只引用，不複製（D92）；只驗證規則邏輯時直接用 Scenario，不必建立 |

### 1.2 各層的視覺化〔共識：D142〕

| 層 | Workbench 的呈現 |
| --- | --- |
| 1 行為 | 大綱樹（2026-12-18 由 D457 修訂：使用者目標 → 章 → Feature → Rule，加上詞彙表和狀態模型的附錄；2027-01-02 由 D598 修訂：一次只列一類）、追溯矩陣、局部關聯圖（見 [11](domains/11-semantic-spec.md) §6）；Lifecycle 的狀態圖和可用事件表（D250，見 [11](domains/11-semantic-spec.md) §7.5） |
| 2 介面：UI | 畫布、Variant 切換、草圖板、Flow 播放器、渲染證據（沿用 uiux） |
| 2 介面：API | 現成的 OpenAPI 文件渲染器 |
| 2 介面：文案 | key × Locale 的表格 |
| 基礎 | 套件瀏覽，直接渲染 widget 的範例設定 |
| 共用 | 顯示 JSON，列出引用它的 Scenario、operation、Variant、測試案例 |
| 3 驗證依據 | 步驟清單，每一步連到引用的 Flow、operation 或 Scenario |
| 衍生 | readiness、Impact 清單 |

第 1 層以外的畫面細節，以及意圖層的畫面，仍然在各區塊做 UI 時決定（D116）。

## 2. 總覽〔共識：D153〕

specdesk 分成核心和選配模組（D46）。「模組」欄標示每個區塊屬於哪一個；沒啟用的模組不顯示畫面、不列 MCP 工具、不進交接，相關關卡也不適用。

**啟用、依賴和停用**〔共識：D82〕：

- **模組 ID**：`ui`、`i18n`、`api`、`test`，和分類 ID 對齊（D130）；核心一律啟用，不寫進設定〔推得：D46、D130〕。
- **預設**：初始化時只啟用核心。設定精靈（D56 第 2 步）提供常見組合讓人快速選擇，例如「有畫面的產品」是 UI 加 i18n，「library」是核心加 API。
- **依賴**：模組之間沒有硬性依賴。部分規則要兩個模組同時啟用才適用，例如正式 View 的 i18n 欄位必須用 key（D49）需要 UI 加 i18n；~~Partition 的 Design System 欄位需要 UI，字典欄位需要 i18n。~~ 2026-12-19 由 D475 修訂：應用是 UI 模組的資源，它的字典欄位需要 i18n〔推得：D475〕。
- **停用**：
  - 停用是一次配置變更，要核准並 merge（D56）。
  - 資料保留不刪，但隱藏、唯讀；MCP 不列出對應的工具，驗證也不檢查那個模組。
  - 從其他資源指向停用模組的關聯（例如 ~~Rule 的 `governedBy` 指向 API 契約~~，2026-12-18 由 D463 拿掉 `governedBy`）保留，標示「模組已停用」，不算失效的關聯。
  - 重新啟用就恢復原狀。
  - 清除停用模組的資料（軟刪除它的所有資源）第一版不做。

| 區塊 | 模組 | 管理的內容 | 權威來源 | 生命週期 | 依賴 |
| --- | --- | --- | --- | --- | --- |
| [想法與主題](domains/10-ideas.md) | 核心 | 主題：粗略想法、user story 草稿、參考資料；待確認問題用 Review thread（D64、D65） | 非權威 | 進行中 → 已封存；已封存可以重開〔共識：D454〕 | — |
| [語意規格](domains/11-semantic-spec.md) | 核心 | Story、Feature、Rule、Scenario、~~Contract、Clause~~、名詞（D321、D336）、操作（D463）；選用的 Lifecycle（D231） | 新工具（重用 spec-tool 模型） | 沒有狀態欄位；merge 進目標分支就是權威（[11](domains/11-semantic-spec.md) §4） | 想法 |
| [線框草圖](domains/12-wireframes.md) | UI | Agent 畫的低保真草圖 | 非權威 | 草圖 → 選定／放棄 → 轉正 | 想法、語意規格（參照） |
| [Design System](domains/13-design-system.md) | UI | Design System 套件：DESIGN.md、tokens、widgets、主題、viewport（D33） | Design System 套件本身；specdesk 只讀取、驗證和瀏覽（D30、D33） | 建立中 → 可用 → 演進 | — |
| [正式 UI 規格](domains/14-ui-spec.md) | UI | View、Variant、Flow、渲染證據；應用（有畫面的前端，例如前台、後台管理介面，D475） | 新工具（證據是衍生資料） | `stage: formal`；merge 進目標分支就是權威 | Design System、語意規格、i18n |
| [i18n](domains/15-i18n.md) | i18n | 具名字典：`Record<字典, Record<locale, Record<key, text>>>`；~~每個 Partition 最多指定一份，可以共用（D51、D53）~~ 每個應用可以用多份，多個應用可以共用同一份（2026-12-19 由 D475 修訂）（2026-12-18 由 D470 修訂：key 另外帶變數宣告 `params`） | specdesk（第一版只有由 specdesk 管理的字典，D45） | 隨變更集 merge | 無；搭配 UI 模組時，key 由 View 使用、由 renderer 翻譯 |
| [API 契約](domains/16-api-contract.md) | API | OpenAPI 文件 | OpenAPI 檔 | merge 進目標分支就是權威 | — |
| [交接](domains/18-handoff.md) | 核心 | Implementation Context、Issue 草稿 | 衍生 | 每次產生 | 所有權威區塊 |
| [測試案例](domains/19-test-cases.md) | 測試案例 | 測試案例：引用 Flow、API operation、Scenario 的步驟，加上 `verifies` 和範例資料；只提供測試依據，不管執行結果（D90、D92） | specdesk | 隨變更集 merge | 語意規格；UI、API（參照，選用） |
| [範例資料](domains/19-test-cases.md) | 核心 | 具名的 JSON 資料集，被 Scenario、API operation、Variant、測試案例引用（D91） | specdesk | 隨變更集 merge | — |

## 3. 依賴方向〔共識：D153〕

分層和各層的職責以 §1 為準；下圖只畫主要的依賴。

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
範例資料（核心共用）：被 Scenario、API operation、Variant、測試案例引用
交接：從語意規格、UI、API 出發，沿關聯讀取所有區塊（見 18 §2）
```

- 2026-12-18 由 D463 修訂：圖裡的 `invokes`、`governedBy` 拿掉。正式 UI 規格的轉場、動作和 Variant，以及 API 契約的 operation，都用結構性引用指向語意規格裡的操作；「UI 呼叫哪個 API」由「轉場 → 語意操作 → 實現它的 API operation」推出來〔共識：D463〕。

## 4. 不由我們管理的東西〔共識：交接文件；D20、D22 修訂〕

| 內容 | 由誰管 |
| --- | --- |
| 版本歷史的儲存 | Git。分支、merge 和核准建立在 Git 上，但由 specdesk 執行（見 [23 Git](cross-cutting/23-git-team-server.md)） |
| 工作分配、進度、CI | GitHub／GitLab |
| 產品的實作程式碼 | 產品的 repo，由人指揮的 Developer Agent 撰寫，走平台的 PR／MR |
| i18n 的 runtime 實作 | renderer 選用的 i18n 框架（D15），見 [15-i18n.md](domains/15-i18n.md) |

## 5. 問題紀錄

- ~~i18n 字典到底由誰管~~：由 specdesk 管理（D45、D53），見 [15-i18n.md](domains/15-i18n.md)。
- ~~viewport 和主題要從 Workspace 設定搬進 Design System 嗎~~：定義放進 Design System 套件，由各 ~~Partition~~ 應用選用（D33、D52；2026-12-19 由 D475 修訂），見 [13-design-system.md](domains/13-design-system.md)。
- ~~想法草稿和線框草圖要不要合成同一個區塊~~：不合併（D64），見 [10-ideas.md](domains/10-ideas.md)。
