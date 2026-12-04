# 26 新 repo、舊套件、分階段

[← 索引](../README.md)

## 1. 已確認〔共識：2026-11-18〕

- 合併成一套新工具，取代 uiux 和 spec-tool。
- 新工具完成後，`@deviltea/uiux` 和 `@deviltea/spec-tool` 一起標註為已併入，並 archive。
- 新 repo 是 private，內容從 uiux 複製後修改。
- ~~**分階段的順序**~~：2026-11-20 依 D1–D110 重排，見 §2（D111）。原本的順序：
  1. 新 repo、#491 的 P2–P4；
  2. 語意模型、關聯、交接；
  3. 草圖和轉正；
  4. OpenAPI；
  5. 平台整合和 skills。

## 2. 分階段〔共識：D111、D112、D113〕

| 階段 | 內容 | 結束時可以做到 |
| --- | --- | --- |
| 0 基礎 | 從 uiux 1e82b6db 之後複製並改名（D88、D89）；平台層：帳號、可以替換的登入介面加上本機帳號密碼、平台管理員、專案清單、專案的 G0、ENV 設定（D117、D118、D121）；資料庫同時支援 SQLite 和 PostgreSQL（D120）；職責和權限的框架、核准規則（D122、D124）；儲存引擎：JSON、schemaVersion 1、UUIDv7、revision CAS、交易日誌、軟刪除（D58、D59）；變更集：squash、遠端備份、改目標（D21、D86、D87）；merge 和合併前的限制（D22）；分支模型和分支合併（D83）；兩類 token，一個 token 屬於一個專案（D85、D123）；audit 和 trailer；模組啟用機制（D46、D82）；MCP 和 Workbench 的骨架；完整映像（D96）；建立專案的預設職責、變更集的草稿狀態、衝突處理（D131–D133）；專案的封存和刪除（D136） | 建立專案後，空的 Workspace 可以走完「寫入 → 核准 → merge → push」；驗收情境另外涵蓋同步和衝突、改目標、備份還原、push 被拒的兩種情況、崩潰復原，SQLite 和 PostgreSQL 兩邊都要跑（D187） |
| 1 語意規格和共用機制 | 語意模型和批次寫入工具（D67）；選用的 Lifecycle 資源（merifold 的有限狀態行為模型），Rule 錨定到狀態和轉換、從模型衍生 Gherkin 和測試路徑（D231–D234）；Gherkin 匯出（D59、D66）；九種關聯和結構性引用、衍生索引、失效引用驗證（D95、D110）；Impact、影響確認串、mention 和收件匣（D147–D150）；主題（D63–D65）；Review：四種狀態、錨點、歸檔、Decision（D73–D77、D99）；範例資料（D91）；Asset；交接的核心部分、G2 框架、`readiness`（D84）；spec-tool 的測試和 fixture 當作回歸基準（D113）；語意規格的畫面（D142）；影響確認的結果和再寫入（D151、D152）；Asset 的權限（D154）；新的錨點（D155）；交接的展開（D156） | spec-tool 的功能都有了，specdesk 可以管理自己的規格，開始重新撰寫 specdesk 自己的語意規格（§3） |
| 2 UI 模組 | Design System：套件格式、上傳、隔離、widget catalog、DESIGN.md、版本切換（D30、D101、D103）；Partition 和渲染情境（D51、D52）；i18n 模組（D53、D102）；View Spec、Variant 樹、root widget、導覽事件（D104–D108）；Flow；證據；G1（D81）、需求覆蓋；`feature` 標籤移除（D158）；證據的過期判斷、必須擷取的組合和擷取方式（D159、D170）；翻譯缺漏的處理（D160）；切換 Design System 版本的影響範圍（D161、D172） | uiux 的功能都有了，開始撰寫 specdesk 自己的 UI 規格（§3） |
| 3 草圖和轉正 | 草圖 widget、草圖板；轉正和對應（D94）；轉正時阻擋還開著的草圖留言 | |
| 4 API 模組 | OpenAPI 撰寫和驗證（D79、D80）；`invokes`／`governedBy`、API diff；範例資料展開成 `examples`、範例資料的 schema 驗證 | |
| 5 測試案例模組 | 測試案例（D92）；`get_test_basis`、交接的 `tests[]`、`fixtures[]`（D93）；測試依據覆蓋 | |
| 6 交付和發佈 | `prepare_work_items`；skills 發佈（npm 加上 SEP-2640）；release 快照（D60、D98）；schema 升級機制（D62、D112）；第一次公開發佈；archive uiux 和 spec-tool | |

- **排序的理由**：
  - 模組啟用機制、分支模型和 token 在第 0 階段：之後每個區塊都依模組決定開關，每次寫入都經過 token 和變更集。
  - 主題、Review、範例資料在第 1 階段：它們屬於核心，語意節點用 `derivedFrom` 指向主題，待確認問題就是 Review thread（D63、D65）。
  - UI 模組排在草圖之前：轉正後的 View 要在 merge 時通過 G1（D81、D94）。
  - 第 3、4、5 階段互不依賴（D82），可以對調。測試案例排在最後，是因為它的步驟引用 Flow 和 API operation，那兩者先完成，測試案例才完整。
- **隨各階段一起加入**：每個模組加上自己的交接欄位、G2 檢查、skill 內容，以及權限的內容分類（D122）；第 6 階段只做正式交付和發佈。
- **測試依據覆蓋**〔推得：D90、D264〕：第 1 階段就計算 D264 的驗證依據（Scenario 示範、通過檢查器的決策表、invariant 錨點、人在 review 接受的其他依據）；第 5 階段只是把測試案例的 `verifies` 也算進去。
- **第 1 階段的結束條件等 merifold 0.2.0**〔共識：D240〕：0.2.0 晚到時，先完成其他工作項目，並開始重寫 specdesk 自己不用 Lifecycle 的規格。merifold 0.2.0 已在 2026-12-03 發布〔背景〕。
- **開工前先確認草案**：每個階段開工前，先確認相關章節裡標成「草案」的段落。這些段落大多已經被決定限制住，但還沒有逐段確認。2026-11-24 第一版範圍內的草案已經全部確認（D135、D153、D157、D163），之後新增的草案照同樣方式處理；第 1 階段計畫新增的草案在 2026-12-03 確認（D250）。
- **schema 升級的時機**（D112）：在第一次公開發佈之前，schemaVersion 維持 1；格式改變時，specdesk 自己的規格由 Agent 或一次性的腳本調整，不提供升級程式（D162 修訂，原本是重跑轉換腳本）。代價是發佈前不讓外部團隊長期使用。發佈之後依 D62，每次改 schema 都附上升級程式。
- D22 之後不再需要 provider adapter 和開 PR。

## 3. 起點資料〔共識：D162〕

- **dogfood 只當參考資料，不轉換**：從 uiux 複製來的 `.spec/` 和 dogfood 的 `.uiux/`，範圍和格式都和 specdesk 差很多，轉換之後大部分仍要重寫，所以直接重寫。新格式從 schemaVersion 1 開始，和舊格式沒有關係。
- **specdesk 自己的規格重新撰寫**：
  - 第 1 階段完成後，在 specdesk 上建立專案，開始撰寫語意規格；第 2 階段完成後，再撰寫 UI 規格。
  - merifold 0.2.0 晚到時，不用 Lifecycle 的語意規格可以在第 1 階段結束前先開始重寫〔共識：D240〕；重寫前先處理試作找到的第 0 階段候選缺口（D243）。
  - 依 D70 放在專用的規格 repo，不放在程式碼 repo。
  - 流程就是既有專案導入（[01](../01-lifecycle.md) §5，D137）：Agent 參考舊資料，用一般的寫入工具分批寫進變更集。
  - 14 §2.1 的分類結果（套話、建模說明、和 Rule 重複、混合內容，D104）是重寫時判斷內容要不要留、要放在哪裡的依據；View 直接照大顆粒的切法撰寫（D106），Variant 直接寫成樹（D108）。
- **dogfood 期間要做的事**：D260–D270 的「dogfood」指在 specdesk 上重寫 specdesk 自己的規格（上一條）〔推得：D162、D270〕。
  - **收集統計**〔共識：D270〕：暫時維持現在的資源模型；dogfood 期間收集各種資源建立的數量、Rule 和 Clause 互轉的次數、review 時被改掉的錨點種類、寫入被拒絕的原因，dogfood 之後依這些資料重新評估（[11](../domains/11-semantic-spec.md) §9）。Rule 和 Clause 要不要合併（D260）也用這份資料。
    - 收集方式〔共識：D283〕：寫入被拒不會留在 Git 裡，所以服務在資料庫記一張計數表，只記「被拒原因代碼 × 日期 × 專案」，不記內容；只給平台管理者看，dogfood 結束後可以清掉。其他三項事後從 Git 歷史和 Review 紀錄分析，不另外記。
  - **小規模的對照試驗**〔共識：D268〕：拿一章 RFC 做歷史重播，分兩組：結構化 Markdown 加上同一套撰寫方法（D266，[24](24-mcp-skills.md) §2），對上 specdesk；同一個模型、預算和驗收標準。量測漏掉的下游修改、Impact 的準確度、實作違反隱藏測試的情況、撰寫的 token 和時間、人的審查時間。
  - 對照試驗的結果決定第 6 階段發佈前要不要做完整的三組對照研究（含 ablation）〔時機已定：D268〕。
  - 撰寫方法和審查準則在 dogfood 期間修訂〔共識：D266〕；領域定義和非功能需求的寫法見 [11](../domains/11-semantic-spec.md) §2〔共識：D267〕。
- **不做轉換腳本，也不做匯入指令**：archive uiux 和 spec-tool 時，說明裡寫明沒有自動轉換，要在 specdesk 重新建立。
- **程式碼 repo 裡的複本**〔共識：D188，修訂 D164〕：從 uiux 複製來的 `.spec/`、`.uiux/`，以及後續階段才需要的 uiux 程式碼（預覽、證據、Kit、Adapter、View／Flow／Review 的領域和頁面、交接匯出，連同對應的測試、script 和文件），在第 0 階段一開始（P0-01）全部移出版控。
  - 本機放在 gitignored 的 `.reference/` 裡，內容是 uiux `1e82b6db` 的完整快照，Agent 需要時可以讀。
  - 快照可以隨時從 Git 歷史重建（`git archive 1e82b6db`），新的 clone 和 worktree 照同一個指令取得，不依賴某一台機器上的檔案。
  - 第 0 階段因此不必維持這些程式碼能編譯、測試能過，也不跑依賴 `.spec/`、`.uiux/` 的檢查。之後各階段照 RFC 重寫，需要時參考快照。
- `.uiux/kit/` 是 Kit 元件的原始碼，屬於程式碼，不是要重寫的規格資料；它跟著 `.uiux/` 一起移出版控〔推得：D188〕。Workbench 已經複製進 `app/` 的元件留在版控，當一般程式碼維護。specdesk 自己的 UI 規格要用 Kit 時，依 D30 建置成套件後上傳。

## 4. 問題紀錄

1. ~~產品名稱、CLI 名稱~~：產品名稱是 specdesk（D16）。CLI 指令是 `specdesk`，npm 套件發佈成沒有 scope 的 `specdesk`，`@deviltea/specdesk` 先不使用；容器映像是 `ghcr.io/deviltea/specdesk`；環境變數 `SPECDESK_HOME`；MCP server 名稱 `specdesk`（D88）。程式碼裡的名稱在實作時才改。
2. ~~新 repo 的建立時機~~：2026-11-18 已建立（D16、D17）。
3. ~~spec-tool 的測試和 fixture 要不要搬來當作語意模型的回歸基準~~：要，在第 1 階段進行（D113）。
4. 要不要做完整的三組對照研究（含 ablation）〔時機已定：D268〕：依 dogfood 期間小規模對照試驗的結果，在第 6 階段發佈前決定（§3）。

## 5. 各章剩下小題的決定時機〔共識：D114、D115、D116〕

| 項目 | 處理 |
| --- | --- |
| [01](../01-lifecycle.md) §6 各階段的 Workbench 畫面 | 各區塊做 UI 時決定 |
| [13](../domains/13-design-system.md) §8 套件的 manifest schema、大小上限 | manifest 是外部產製的套件要遵守的契約，第 2 階段開工前決定；大小上限的數值在實作時決定 |
| [14](../domains/14-ui-spec.md) §5 證據擴充到語意規格 | 第一版不做，列入 [backlog](../backlog.md)（D114） |
| [15](../domains/15-i18n.md) §10 key 層級的說明和字數上限 | 已在 backlog |
| [16](../domains/16-api-contract.md) §3 OpenAPI 函式庫 | 第 4 階段實作時決定 |
| [19](../domains/19-test-cases.md) §7 範例資料互相引用、多語系的範例資料 | 第一版不做，列入 backlog（D114） |
| [20](20-storage-identity.md) §8 沒有引用的 Asset | 不自動清理，比照 D97（D115） |
| [20](20-storage-identity.md) §9 交易日誌和鎖的位置 | 服務的資料目錄（D115） |
| [22](22-access-approval.md) §6 合併前限制的完整清單、trailer 格式 | 已決定（D127–D130） |
