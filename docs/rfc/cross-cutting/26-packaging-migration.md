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
| 1 語意規格和共用機制 | 語意模型和批次寫入工具（D67）；選用的 Lifecycle 資源（merifold 的有限狀態行為模型），Rule 錨定到狀態和轉換、從模型衍生 Gherkin 和測試路徑（D231–D234）；Gherkin 匯出（D59、D66）；九種關聯（2026-12-18 由 D463 改成七種）和結構性引用、衍生索引、失效引用驗證（D95、D110）；Impact、影響確認串、mention 和收件匣（D147–D150）；主題（D63–D65）；Review：四種狀態、錨點、歸檔、Decision（D73–D77、D99）；範例資料（D91）；Asset；交接的核心部分、G2 框架、`readiness`（D84）；spec-tool 的測試和 fixture 當作回歸基準（D113）；語意規格的畫面（D142）；影響確認的結果和再寫入（D151、D152）；Asset 的權限（D154）；新的錨點（D155）；交接的展開（D156） | ~~spec-tool 的功能都有了~~ 涵蓋 spec-tool 的使用情境（D335），specdesk 可以管理自己的規格，開始重新撰寫 specdesk 自己的語意規格（§3） |
| 2 UI 模組 | Design System：套件格式、上傳、隔離、widget catalog、DESIGN.md、版本切換（D30、D101、D103）；~~Partition~~ 應用和渲染情境（D51、D52、D475；2026-12-19 由 D475 修訂：Partition 改成應用），以應用為範圍取用規格材料（D475 (4)）；i18n 模組（D53、D102）；View Spec、Variant 樹、root widget、導覽事件（D104–D108）；Flow；證據；G1（D81）、需求覆蓋；`feature` 標籤移除（D158）；證據的過期判斷、必須擷取的組合和擷取方式（D159、D170）；翻譯缺漏的處理（D160）；切換 Design System 版本的影響範圍（D161、D172） | 涵蓋 uiux 的使用情境（D447），開始撰寫 specdesk 自己的 UI 規格（§3） |
| 3 草圖和轉正 | 草圖 widget、草圖板；轉正和對應（D94）；轉正時阻擋還開著的草圖留言 | |
| 4 API 模組 | OpenAPI 撰寫和驗證（D79、D80）；~~`invokes`／`governedBy`~~（2026-12-18 由 D463 修訂：API operation 的 `operation` 指向語意操作、結果對到 response）、API diff；API 照服務分組、以服務為範圍取用規格材料（2026-12-19，D475 (4)、(6)）；範例資料展開成 `examples`；~~範例資料的 schema 驗證~~（範例資料以名詞當型別改在 W-03 做，D333） | |
| 5 測試案例模組 | 測試案例（D92）；~~`get_test_basis`、~~交接的 `tests[]`（D461 之後是取用規格材料的一種材料 `tests`）、`fixtures[]`（D93）；測試依據覆蓋 | |
| 6 交付和發佈 | `prepare_work_items`；skills 發佈（npm 加上 SEP-2640）；release 快照（D60、D98）；schema 升級機制（D62、D112）；第一次公開發佈；archive uiux 和 spec-tool | |

- **排序的理由**：
  - 模組啟用機制、分支模型和 token 在第 0 階段：之後每個區塊都依模組決定開關，每次寫入都經過 token 和變更集。
  - 主題、Review、範例資料在第 1 階段：它們屬於核心，語意節點用 `derivedFrom` 指向主題，待確認問題就是 Review thread（D63、D65）。
  - UI 模組排在草圖之前：轉正後的 View 要在 merge 時通過 G1（D81、D94）。
  - 第 3、4、5 階段互不依賴（D82），可以對調。測試案例排在最後，是因為它的步驟引用 Flow 和 API operation，那兩者先完成，測試案例才完整。
- **隨各階段一起加入**：每個模組加上自己的交接欄位、G2 檢查、skill 內容，以及權限的內容分類（D122）；第 6 階段只做正式交付和發佈。
- **測試依據覆蓋**〔推得：D90、D264〕：第 1 階段就計算 D264 的驗證依據（Scenario 示範、通過檢查器的決策表、invariant 錨點、人在 review 接受的其他依據）；第 5 階段只是把測試案例的 `verifies` 也算進去。
- **第 1 階段的結束條件 1**〔共識：D335〕：上表第 1 階段的「spec-tool 的功能都有了」改成「涵蓋 spec-tool 的使用情境」：spec-tool 的每個案例都有對應的處理（保留、改寫或不搬），不要求和 spec-tool 的行為一致，RFC 和 spec-tool 衝突時以 RFC 為準；P1-02 的對照表照新格式改寫。D113（回歸基準）保留。
- **第 2 階段的結束條件**〔共識：D447〕：照同樣的讀法，上表第 2 階段改成「涵蓋 uiux 的使用情境」：uiux 的每個案例都有對應的處理（保留、改寫或不搬），不要求和 uiux 的行為一致，RFC 和 uiux 衝突時以 RFC 為準。
- **基礎重構和 W-03 排在恢復第 1 階段之前**〔共識：D320〕：順序是基礎重構（F）→ W-03 → 第 1 階段剩下的項目，細節見 [plan/phase-1](../../plan/phase-1.md)。
- **第 1 階段的結束條件等 merifold 0.2.0**〔共識：D240〕：0.2.0 晚到時，先完成其他工作項目，並開始重寫 specdesk 自己不用 Lifecycle 的規格。merifold 0.2.0 已在 2026-12-03 發布〔背景〕。等待條件已經滿足，這一條只留作歷史紀錄（D325）。
- **開工前先確認草案**：每個階段開工前，先確認相關章節裡標成「草案」的段落。這些段落大多已經被決定限制住，但還沒有逐段確認。2026-11-24 第一版範圍內的草案已經全部確認（D135、D153、D157、D163），之後新增的草案照同樣方式處理；第 1 階段計畫新增的草案在 2026-12-03 確認（D250）。
- **schema 升級的時機**（D112）：在第一次公開發佈之前，schemaVersion 維持 1；格式改變時，specdesk 自己的規格由 Agent 或一次性的腳本調整，不提供升級程式（D162 修訂，原本是重跑轉換腳本）。代價是發佈前不讓外部團隊長期使用。發佈之後依 D62，每次改 schema 都附上升級程式。
- D22 之後不再需要 provider adapter 和開 PR。

## 3. 起點資料〔共識：D162〕

- **dogfood 只當參考資料，不轉換**：從 uiux 複製來的 `.spec/` 和 dogfood 的 `.uiux/`，範圍和格式都和 specdesk 差很多，轉換之後大部分仍要重寫，所以直接重寫。新格式從 schemaVersion 1 開始，和舊格式沒有關係。
- **specdesk 自己的規格重新撰寫**：
  - 第 1 階段完成後，在 specdesk 上建立專案，開始撰寫語意規格；第 2 階段完成後，再撰寫 UI 規格。
  - merifold 0.2.0 晚到時，不用 Lifecycle 的語意規格可以在第 1 階段結束前先開始重寫〔共識：D240〕；重寫前先處理試作找到的第 0 階段候選缺口（D243）。
  - 2026-12-13：W-03j 做完之後，先用 specdesk 重寫一小塊自己的規格（W-06，[plan/phase-1](../../plan/phase-1.md)），排在 W-05（guard 抽象）的設計之前，讓設計有真的規格可以看；整份重寫的時機、下面的統計和對照試驗照舊〔共識：D397〕。~~寫哪一塊、放在哪裡、寫完留不留、算不算統計期間還沒有定，在 W-06 開工前的設計由 owner 確認〔待討論〕。~~ 2026-12-14 定下〔共識：D400、D401〕：寫「變更集從草稿到 merge」這一塊；放在專用的規格 repo `DevilTea/specdesk-spec`；寫完留下來當整份重寫的起點，並註明之後可以重寫；不算下面的統計期間，寫的過程卡在哪裡記在 W-06 自己的紀錄。實例分兩步：W-06 用接手開發的雲端環境裡暫時的實例，整份重寫之前再架長期的（架在哪裡那時由 owner 決定），兩台不同時綁同一個 repo。2026-12-16 owner 決定長期的實例架在 owner 自己的 homelab〔共識：D441〕。
  - 2026-12-17 起在長期的實例上試寫一個領域：試寫期間 RFC 仍是權威，試寫完再決定規格寫進去之後 RFC 的地位〔共識：D442〕；試寫不算下面的統計期間，D283 的計數表在整份重寫之前做〔共識：D443〕（計數表的時機 2026-12-18 由 D456 修訂，見下面「統計」）；`specdesk-spec` 的 Workspace 內容一律透過長期實例的變更集修改，不再在本機副本寫好再 push〔共識：D444〕。
  - 2026-12-17 起把 RFC 逐步轉移進 `specdesk-spec`：homelab 的工作階段用 Agent token 透過 MCP 寫、用 Workbench 帳號審查和核准，寫和審可以由不同的 subagent 擔任；轉移完的部分改以規格為權威，還沒有轉移的照 D442；缺口和各章節的轉移狀態記在 [plan/spec-migration-record](../../plan/spec-migration-record.md)〔共識：D452〕。
  - 審查的一方核准之後也 merge〔共識：D452〕。
  - ~~轉移的細節還沒有定：章節怎麼標示成已轉移、兩邊不一致時以哪一邊為準、之後的決定記在哪裡；AI 操作的帳號核准怎麼對上 [22](22-access-approval.md) §1.2、§2；這段期間算不算下面的統計期間，D283 的計數表要不要先做〔待討論〕。~~ 2026-12-18 定了，見下面三條。
  - 已轉移的標示和凍結〔共識：D456〕：一個章節轉移的變更集 merge 進 `specdesk-spec` 之後，RFC 那一節標「已轉移」並凍結，內容以規格為準。之後的決策仍以 D 編號記在 [decisions](../decisions.md)，規格的內容走變更集修改。「已轉移」的標示和凍結的檢查（例如 `docs/rfc/tools/check.mjs` 擋已轉移章節的內容修改）一起做，是之後的工作項目（[plan/phase-1](../../plan/phase-1.md) 的「之後的工作」）。
    - 現況〔實作：#285〕：轉移的章節在標題標 `〔已轉移：specdesk-spec <commit>〕`（凍結）或 `〔已轉移、待同步：specdesk-spec <commit>〕`（[plan/spec-migration-record](../../plan/spec-migration-record.md) §4.7 的待同步清單，同步的變更集 merge 之後才凍結），寫法見 [README](../README.md) 的「狀態標記」。凍結章節的內容 sha256 記在 [migrated-frozen.json](../migrated-frozen.json)，`docs/rfc/tools/check.mjs` 比對，內容和清單不符、標記和清單不一致都失敗，不靠 Git 歷史。2026-12-19 凍結的是 22 §1.2、29 §4；10–14 章、22 §3、23 §3 和 23 §5 標待同步。各章節的對應見 spec-migration-record §2。
  - AI 操作的帳號核准〔共識：D456〕：審查的一方用 Workbench 帳號 `temp_claude` 核准和 merge，是轉移期間的明確例外，[22](22-access-approval.md) §1.2、§2 不改；轉移結束後停用 `temp_claude`。「轉移結束」指不必再繼續寫 RFC、全部規格都已經能在 homelab 的 specdesk 上管理的時候（2026-12-18 owner 定，補在 D456）。
  - 統計〔共識：D456〕：轉移期間的寫入被拒計入下面的統計（D270），從 [plan/spec-migration-record](../../plan/spec-migration-record.md) 逐筆記的被拒寫入回填；D283 的計數表排進工作佇列，是之後的實作。
  - 依 D70 放在專用的規格 repo，不放在程式碼 repo。
  - 流程就是既有專案導入（[01](../01-lifecycle.md) §5，D137）：Agent 參考舊資料，用一般的寫入工具分批寫進變更集。
  - 14 §2.1 的分類結果（套話、建模說明、和 Rule 重複、混合內容，D104）是重寫時判斷內容要不要留、要放在哪裡的依據；View 直接照大顆粒的切法撰寫（D106），Variant 直接寫成樹（D108）。
- **dogfood 期間要做的事**：D260–D270 的「dogfood」指在 specdesk 上重寫 specdesk 自己的規格（上一條）〔推得：D162、D270〕。
  - **收集統計**〔共識：D270〕：暫時維持現在的資源模型；dogfood 期間收集各種資源建立的數量、Rule 和 Clause 互轉的次數、review 時被改掉的錨點種類、寫入被拒絕的原因，dogfood 之後依這些資料重新評估（[11](../domains/11-semantic-spec.md) §9）。~~Rule 和 Clause 要不要合併（D260）也用這份資料。~~ Rule 和 Clause 要不要合併改在基礎重構期間用小型對照決定（D322）；名詞節點和 Rule、Clause 各自一個檔案已經由 D321 決定。2026-12-08 依小型對照決定合併（D336），統計裡的「Rule 和 Clause 互轉的次數」不再有意義〔推得：D336〕。
    - 收集方式〔共識：D283〕：寫入被拒不會留在 Git 裡，所以服務在資料庫記一張計數表，只記「被拒原因代碼 × 日期 × 專案」，不記內容；只給平台管理者看，dogfood 結束後可以清掉。其他三項事後從 Git 歷史和 Review 紀錄分析，不另外記。轉移期間的寫入被拒計入統計，從轉移的紀錄回填〔共識：D456〕。
      - 算哪些被拒〔共識：D462〕：merge 被拒（例如 409 `merge.restrictions`）也記進計數表，原因代碼分得出 merge 和寫入，報表把兩者分開列，不合併計數。刻意的試寫照記，服務不分辨寫入的意圖；從轉移紀錄回填時不算刻意的試寫，merge 被拒照樣回填。
      - 計數表的範圍〔共識：D480〕：算寫規格內容、設定和 merge 被拒；分支合併被拒也記，報表另列一組。只算操作自己的代碼，也就是規格內容或規則造成的拒絕；登入、權限、輸入格式（`malformed_payload`）、狀態（例如 Workspace 未初始化、資源讀不懂、封存中）、找不到、暫時的失敗或競爭（例如 push 被拒、目標分支一直在動、結果不明）都不算。原因代碼兩層都記：回應的頂層代碼，加上它底下的診斷碼。讀取先只有 HTTP。專案刪除時，它的計數和回填紀錄一起刪（[29](29-platform-accounts.md) §7）。
      - 現況〔實作：#286〕（Issue #267 B，2026-12-19）：平台資料庫的 `rejection_counts`（migration 22）記專案 × UTC 日期 × 回應的頂層代碼的次數，另外記同一次被拒裡和頂層代碼不同的診斷碼各出現幾次；不記內容。記的時機：MCP 寫 Workspace 內容的工具（語意節點、Workspace 設定、Asset、範例資料、主題）和 HTTP 的 Asset、Workspace 設定寫入路由、merge、分支合併被服務拒絕，HTTP 狀態是 4xx，而且頂層代碼在允許清單裡（`src/platform/rejections/counts.ts` 的 `REJECTION_CODE_RULES`；寫入算內容不合法和規則沒通過，merge 和分支合併只算 `merge.restrictions`、`branch_merge.restrictions`；傳輸編碼不對的 `asset.invalid_base64` 是輸入格式，不算；測試檢查每個服務的錯誤代碼都分過類）。expected revision 不對（`*.revision_conflict`）算規則造成的拒絕〔推得：D456 例子 (3)、D462〕。頂層代碼算、但診斷全部是狀態、找不到或輸入格式時也不算，例如 `semantic.invalid_batch` 只因為 `expectedRevisions` 指到不存在的 ID（`NON_CONTENT_DIAGNOSTIC_RULES`）。計數一次只跑一個交易，關閉伺服器時先等它寫完（最多 5 秒）再關資料庫。路由用專案 ID 或 slug 定址都記；Asset 的 HTTP 上傳在讀 body 時超過上限，也照服務的順序以 `asset.too_large` 拒絕並計數。計數不等寫完就回應，記不進去只寫 log。平台管理員用 `GET /api/platform/rejection-counts` 讀，`writes`、`merges`、`branchMerges` 三組分開列。轉移紀錄用 `specdesk project rejections backfill <slug> spec-migration-2026-12-17` 回填（寫入被拒 4 次、merge 被拒 2 次，不含 3 次刻意的試寫；merge 被拒的診斷碼 `merge.conflicts`、`merge.impact_confirmations` 是從轉移紀錄的敘述推出來的；`--dry-run` 只印出會加什麼），同一份只回填一次，記進平台 audit log（`project.rejection_backfill_applied`）。
  - **小規模的對照試驗**〔共識：D268〕：拿一章 RFC 做歷史重播，分兩組：結構化 Markdown 加上同一套撰寫方法（D266，[24](24-mcp-skills.md) §2），對上 specdesk；同一個模型、預算和驗收標準。量測漏掉的下游修改、Impact 的準確度、實作違反隱藏測試的情況、撰寫的 token 和時間、人的審查時間。
  - 對照試驗的結果決定第 6 階段發佈前要不要做完整的三組對照研究（含 ablation）〔時機已定：D268〕。
  - 撰寫方法和審查準則在 dogfood 期間修訂〔共識：D266〕；領域定義和非功能需求的寫法見 [11](../domains/11-semantic-spec.md) §2〔共識：D267〕；領域定義在 D321 之後寫成名詞節點〔共識：D321〕。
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
| [13](../domains/13-design-system.md) §8 套件的 manifest schema、大小上限 | manifest schema 已定案（D448，見 [research/p2-ds-manifest](../research/p2-ds-manifest.md)）；大小上限的數值在實作時決定 |
| [14](../domains/14-ui-spec.md) §5 證據擴充到語意規格 | 第一版不做，列入 [backlog](../backlog.md)（D114） |
| [15](../domains/15-i18n.md) §10 key 層級的說明和字數上限 | 已在 backlog |
| [16](../domains/16-api-contract.md) §3 OpenAPI 函式庫 | 第 4 階段實作時決定 |
| [19](../domains/19-test-cases.md) §7 範例資料互相引用、多語系的範例資料 | 第一版不做，列入 backlog（D114） |
| [20](20-storage-identity.md) §8 沒有引用的 Asset | 不自動清理，比照 D97（D115） |
| [20](20-storage-identity.md) §9 交易日誌和鎖的位置 | 服務的資料目錄（D115） |
| [22](22-access-approval.md) §6 合併前限制的完整清單、trailer 格式 | 已決定（D127–D130） |

## 6. merifold 和 verdifold 的位置和分工〔共識：見各條〕

### 6.1 位置

- **搬進 specdesk repo**〔共識：D304〕：`@deviltea/merifold` 和 `@deviltea/verdifold` 從 `DevilTea/deviltea-labs` 搬進這個 repo 的 `packages/merifold`、`packages/verdifold`。之後兩個套件的開發和維護都在這個 repo。
- ~~**仍是獨立的套件**〔共識：D304〕：兩者照樣可以獨立使用、獨立發布到 npm，保留套件名稱、exports 和 subpaths，各自有自己的版本。兩者都不能依賴 specdesk app。~~ 2026-12-07 由 D310 修訂：兩個套件合併成 private 套件 `bedrock`，見 §9〔共識：D310〕。
  - ~~暫時不發布〔共識：D308〕：2026-12-07 決定 merifold、verdifold 和 §8.2 的新共用套件暫時不發布到 npm，只在 specdesk 使用，保留未來獨立發布的可能，見 §6.3。~~ 2026-12-07 由 D310 修訂：bedrock 是 private，見 §9〔共識：D310〕。
- **遷移那一輪只搬家**〔共識：D304〕：不改 API，不加功能。
- ~~**發布入口和來源 repo 之後才處理**〔共識：D304〕：npm 發布入口的切換（Trusted Publisher）和 deviltea-labs 的退役，等遷移 PR 驗收、owner 確認切換方式之後才做。這樣不會有兩個 repo 同時是維護或發布的入口。~~ 發布入口的部分由 D310 修訂：bedrock 是 private，沒有發布入口要切換〔共識：D310〕。deviltea-labs 的退役照 D304 在遷移 PR 驗收、owner 確認之後執行，2026-12-07 已經完成（deviltea-labs#120，`20a18111`）〔共識：D304〕。
  - ~~發布入口的切換沒有時程〔共識：D308〕：等 owner 決定恢復發布時才做；在那之前兩個 repo 都不發布這些套件。~~ 由 D310 修訂：不發布，見 §9〔共識：D310〕。
- **和 D234 的關係**〔共識：D304〕：D304 補充 D234。specdesk 以 merifold 為相依套件，這點不變。
  - ~~套件放在同一個 repo，不改變 D234 的能力歸屬：哪些能力加進 merifold、哪些留在 specdesk 的整合層，仍照 D234 的準則判斷（[11](../domains/11-semantic-spec.md) §7.4）〔推得：D234、D304〕。~~ 2026-12-07 由 D325 修訂：能力歸屬改依內聚判斷，和 D307 一致（§8.2、[11](../domains/11-semantic-spec.md) §7.4）〔共識：D325〕。
- **舊的來源敘述**〔推得：D304〕：RFC 和計畫裡指向 deviltea-labs 的來源（例如 merifold 0.2.0 的發布 issue、試作的證據）是當時的歷史紀錄，照原樣保留；套件日後的維護來源以 D304 為準。

### 6.2 分工

- **Merifold 表達 lifecycle**〔共識：D305〕：哪些狀態、事件和轉換是合法的。不為了資料契約把 FSM 擴張成資料運算引擎。
- **Verdifold 表達 decision**〔共識：D305〕：依條件選出結果。保留既有的 First Match 和可分析性要求；已經採用的精確數值語意在搬遷時不改。
- ~~**Verdifold 和 specdesk 決策表的關係**〔待討論〕：specdesk 的決策表（D235、D262，[11](../domains/11-semantic-spec.md) §8）由 P1-20 在 specdesk 裡實作。D305 只定兩個套件的分工，沒有決定 specdesk 的決策表要不要改用 Verdifold、共用其中一部分，或維持各自獨立；在決定之前，11 §8 的規則照舊。待回答的問題：~~ 2026-12-07 由 D326 決定：`bedrock/decision` 是唯一的決策模型，新增決策表的格式，specdesk 存這個格式，取代 11 §8 的格式和 P1-20 的檢查器；三種 hit policy 是 bedrock 決策表的原生語意；檢查用方塊代數；這修訂 D305 的「Verdifold 和 specdesk 決策表的關係沒有決定」，decision 除了 First Match 也承載決策表〔共識：D326〕。決策表的格式改變是 Workspace 的 schema 改變，版本照 D332〔共識：D332〕。
  - 2026-12-08 由 D343 修訂「specdesk 存這個格式」：specdesk 存自己的決策表格式（規則 ID、理由、條件用 ID 引用名詞、公式和 Lifecycle 元素），分析時編譯成 `bedrock/decision` 的決策表格式，診斷對回元素的 ID；`bedrock/decision` 仍是唯一的決策語意和檢查引擎。公式和 Predicate 同樣存 SpecDesk 的格式，編譯成 `bedrock/expression` 的輸入。所以 bedrock 的格式演進不等於 Workspace 的 schema 改變，SpecDesk 格式改變才是〔共識：D343〕。
  - ~~決策表的三種 hit policy（unique、first、deny-overrides）和 Verdifold 的 First Match 怎麼對應。~~
  - ~~決策表的檢查（完整性、矛盾和重疊、到不了的規則、D263 的跨模型檢查）和 Verdifold 的可分析性要求有多少重疊。~~
  - ~~如果改用或共用，決策表的格式（11 §8）是不是 Workspace 的 schema 改變，比照 D250 對 merifold Config 的處理。~~
  - ~~**方向：數值區間的檢查交給 `bedrock/decision`**〔共識：D312〕：決策表的數值條件寫成區間時，每個條件獨立的區間用區間掃描，多個輸入互相組合時用 `bedrock/decision` 的 solver 檢查完整性、重疊和缺口（§8.1）。所以 SpecDesk 的決策表之後要能使用 `bedrock/decision` 的 solver；開始使用之前，先完成 D315 的條件式工作（§9.3）。~~ 檢查方法由 D326 改成方塊代數，solver 只當交叉驗證和後援〔共識：D326〕。
    - ~~決策表的格式要不要整個改用 decision 的 wire 格式，以及上面三個問題，仍待討論〔待討論〕。~~ 由 D326 回答。

### 6.3 暫時不發布〔共識：見各條〕

- ~~**只在 specdesk 使用**〔共識：D308〕：merifold、verdifold 和 D307 的新共用套件暫時不發布到 npm，只在 specdesk 使用，保留未來獨立發布的可能。~~ 由 D310 修訂：bedrock 是 private 套件，只在 specdesk 使用〔共識：D310〕。
- **npm 上的現況**〔共識：D308〕：merifold 既有的版本（0.0.0-stage 到 0.2.0）照舊留在 npm；verdifold 不註冊。
- ~~**保留獨立發布的意思**〔推得：D304、D308〕：每個套件維持自己的 package.json、名稱、版本和 exports，不依賴 specdesk app；打包後能在 workspace 外安裝和匯入，用 pack smoke 檢查。~~ 由 D310 修訂：不再保留獨立發布；打包後在 workspace 外安裝、匯入和執行的檢查照樣保留，見 §9〔推得：D310〕。2026-12-08 由 D344 修訂：保留未來獨立發布的可能，bedrock 照樣 private、暫時不發布，見 §9.1〔共識：D344〕。
- ~~**specdesk 發佈物的風險**〔實作：`scripts/smoke-package.mjs`、`Dockerfile`〕：specdesk 的 npm tarball 把 `workspace:*` 改寫成 workspace 的 merifold 版本（目前 `0.2.0`），單獨安裝時從 npm 拿這個版本。workspace 裡的 merifold 一旦和 npm 上的 0.2.0 分歧，specdesk 的 npm tarball 就要把 workspace 套件一起打包，不能再依賴 registry。容器映像不受影響：lockfile 裡是 `link:packages/merifold`，`Dockerfile` 換上同一個 commit 打包的 merifold，不經過 registry。~~ D310 之後 bedrock 只是 specdesk 的 devDependency，見 §9。
  - ~~打包方式（例如 bundle 進發佈物，或改用其他方式）還沒決定〔待討論〕。~~ 結論：不 bundle，bedrock 改成 devDependency，執行時用 Nitro inline 進 `.output` 的程式，見 §9〔實作：`scripts/smoke-package.mjs`、`Dockerfile`〕。

### 6.4 語言〔共識：見各條〕

- **`packages/` 也照 D19**〔共識：D309〕：套件的文件（README、docs）和程式碼註解用台灣繁體中文，和 repo 的其他部分相同。
- **維持原文的部分**〔推得：D304、D309〕：識別名稱、錯誤訊息和其他執行時輸出的字串是套件的對外行為，遷移時不改（D304 不改 API），維持原文。
- **凍結的研究證據不翻譯**〔推得：D304、D309〕：`packages/merifold/research/specdesk-lifecycle-spike` 是逐 byte 保留的證據，屬於資料，不翻譯（D310 之後的位置是 `packages/bedrock/research/lifecycle/specdesk-lifecycle-spike`）。

## 7. 待研究：Expression、Predicate、Operation Contract〔待討論〕

這一節記錄 owner 在 2026-12-07 講明的研究方向。沒有決定編號，不是定案的 API；Expression、Predicate、Operation Contract 是研究用的稱呼。每一小節分成三部分：owner 講明的前提、待驗證的問題、研究要回答什麼和什麼結果會推翻這個方向。這些研究是遷移（D304）之後的下一步，不阻擋遷移。

- **方向已接受**〔共識：D306〕：2026-12-07 owner 接受以這些研究為基礎的語意規格發展方向，內容見 §8。§7.1、§7.3 的前提不變；§7.4 的接點問題保留，在 spike 和之後的討論中回答。這一節的具體格式和語法仍然待討論。

### 7.1 Formula 和 Predicate 的缺口

- **問題**：Formula 描述「值怎麼算」，Predicate 描述「值是否合規」。目前兩者之間有缺口。
- **前提**（owner 講明的方向）：
  - 不開放任意 JS。
  - 不把所有能執行的運算都塞進 Decision Graph。
  - 能對具體輸入求值，不等於 Solver 能證明。Solver 不支援的證明要明確回報「未完成」，不放寬 Verdifold 現有的驗證契約。（2026-12-09 由 D360 補充讀法：需要證明才算完成的檢查證不出時才回報；宣告的主張證不出時只標證據層級。）
- **待驗證**：Formula 和 Predicate 能不能共用同一套 Expression。這套 Expression 要可以序列化、有型別、沒有副作用、能追蹤依賴；Predicate 就是回傳 Boolean 的 Expression。
- **研究要回答**：
  - 共用一套 Expression 之後，Formula 和 Predicate 是不是都不必放寬上面的前提。
  - 哪些 Expression 只能求值、哪些 Solver 能證明，「未完成」的回報範圍有多大。
- **會推翻這個方向的結果**：共用的 Expression 為了容納其中一邊，必須違反上面任何一個前提；或者 §7.3 的案例顯示，不共用也不會重複寫規則。

### 7.2 Operation Contract

- **前提**（owner 講明的方向）：
  - 契約不綁死在 FSM 上。
  - ~~先不新增第三個公開套件，也不承諾這一層最後放在哪裡。~~ 2026-12-07 由 D307 修訂：Expression（名詞和型別、Formula、Predicate）放在新的第三個共用套件（§8.2），再由 D310 修訂成放在 `bedrock/expression`〔共識：D307、D310〕。
    - 2026-12-18 由 D463 定了：Operation Contract 改成語意操作，是 specdesk 的一種語意節點；前置條件是錨在操作上的 condition、permission Rule，後置條件是 `effect` 和 `invariant`，沒有列在結果 `changes` 裡的名詞維持原值（[11](../domains/11-semantic-spec.md) §2「操作」、§7.3）。實作排進第 1 階段計畫的之後的工作（D473）〔共識：D463、D473〕。下一條是之前的紀錄。
    - ~~Operation Contract 本身放在哪一層，D307 沒有寫明〔待討論〕。~~ W-03 不處理，列在 [backlog](../backlog.md) §11；不屬於基礎重構（F-00）的範圍。2026-12-14 owner 先定了方向（D406；是方向，不是定案，研究結果可以推翻）：契約的格式放在 specdesk，當成 Rule 的一種結構化內文，前後兩組值的求值重用 `bedrock/expression` 的 `followUp`，不開新套件；做不做等 W-06 那一小塊寫完再決定。2026-12-17 試寫 token 時遇到了現有寫法表達不了的實例，owner 決定把第 (4) 點「事件宣告會改哪些名詞」排進第 2 階段，只做設計（D451 第 (1) 點）：宣告寫在錨在事件上的 Rule，Lifecycle 的撰寫格式不改，沒有列出的名詞維持不變，改成什麼值先寫在文字裡；同時設計「建立」這個錨點（D451 第 (3) 點）。同一天「改成什麼值先寫在文字裡」由 D455 第 (3) 點修訂：結構化的後置條件也納入 P2-15 的設計，模型從 before 和事件算出 actual，在 Scenario 裡和作者寫的 expected 比對，格式照 D406 第 (2) 點的方向在設計時定。Operation Contract 其餘的部分照舊待研究。
- **待驗證**：
  - 能不能重用 Predicate 表達 precondition、postcondition 和 frame condition（操作沒有改到的部分維持不變）。
  - Merifold 的事件可以引用契約；pure function 或 API 也可以單獨使用同一份契約，不需要 FSM。
- **研究要回答**：契約引用 Predicate 時，哪些條件能驗證、由哪一層驗證；契約和 Merifold、Verdifold 之間要不要新的抽象。
- **會推翻這個方向的結果**：§7.3 的案例裡，precondition、postcondition 用既有的 Verdifold 條件或 Merifold 的事件就能表達，沒有重複，也沒有驗證不到的地方。

### 7.3 第一個研究案例：訂單付款

- **案例設定**（owner 講明）：
  - 總額公式只定義一次。
  - 付款金額的合規檢查引用同一個總額。
  - Verdifold 選出允許或拒絕，以及原因。
  - Merifold 只負責付款成功後的狀態轉換。
- **用這個案例檢查**：
  - 是不是得重複寫規則。
  - 每一層能驗證什麼。
  - 是不是真的需要新的抽象。
- 案例的具體欄位、公式和狀態在研究時才定，這裡不預先決定。

### 7.4 和 specdesk 既有設計的接點

只列問題，還沒有結論：

1. ~~Verdifold 和 specdesk 決策表（D235、D262、P1-20）的關係，見 §6.2。~~ 由 D326 回答，見 §6.2〔共識：D326〕。
2. D263 的跨模型 guard 檢查在可達快照上評估決策表的 guard，而且不做 data-aware 的 model checking。如果之後 guard 能引用 Predicate 或 Expression，這條界線要怎麼維持？
   - D345 在 W-03 之後安排 spike，研究 Lifecycle 的有限資料變數和 guard 抽象（決策表條件當布林狀態一起探索）；結果可能修訂 D263，要 owner 確認，在那之前 D263 照舊〔共識：D345〕。2026-12-13：guard 抽象不等 spike，排進計畫補做（W-05），spike 只剩有限資料變數，見 [11](../domains/11-semantic-spec.md) §7.4〔共識：D396〕。
   - 2026-12-15 S-01 的結論：有上限的計數器寫成合成裡的 member，是狀態，不是資料；D263 只改寫固定說明的「不算次數」那一句，會看資料的 model checking 照舊不做，見 [11](../domains/11-semantic-spec.md) §7.5「次數和時間」〔共識：D416、D418、D419〕。
3. D232 的「模型管順序，Rule 管條件」：Operation Contract 的 precondition 和 condition Rule 是同一件事，還是兩層？Merifold 的事件引用契約時，條件的權威在 Rule 還是契約？ 2026-12-14 的方向（D406，研究結果可以推翻）：當成同一件事，權威留在 Rule；契約不另寫一份前置條件，只補後置條件和「哪些東西不變」。2026-12-18 由 D463 定了：條件寫在錨在操作上的 Rule，Lifecycle 管順序不變（D232）。
4. ~~語意規格已經有 Contract 節點（D260，[11](../domains/11-semantic-spec.md) §2），範圍是 OpenAPI 表達不了的外部契約和跨 Feature 的義務。Operation Contract 和它是不是同一個概念，名稱會不會混淆？~~ 2026-12-08 起語意規格沒有 Contract 節點（D336），名稱不會混淆；Operation Contract 本身仍在 backlog §11（2026-12-18 由 D463 改成語意操作，見 §7.2）。
5. ~~Solver 回報的「未完成」，和 D265 的四種診斷（特別是「未完成」和「檢查沒有完成」）怎麼對應？~~ 由 D312 回答：solver 不支援的證明歸到「檢查沒有完成」；公式求不出值、跨層缺口歸到「未完成」（§8.1 第 5 題）〔共識：D312〕。
6. ~~Expression 的求值和依賴追蹤如果放進 merifold 或 verdifold，是否符合 D234「需要套件內部時才加進套件」的準則？~~ Expression 放在新的第三個共用套件，不放進 merifold 或 verdifold（D307，§8.2）。

## 8. 語意規格之後的發展方向和套件分工〔共識：見各條〕

### 8.1 方向

- **定位**〔共識：D306〕：這是語意規格之後的發展方向，不是第 1 階段的工作項目，也不改現有的計畫。具體格式、語法、儲存位置，以及要不要納入哪個階段，由訂單付款案例的 spike（§7.3）結果決定，再由 owner 確認。
- **範圍**〔共識：D306〕：只在出錯代價高的地方要求正規化，文字 Rule 照樣允許。spike 結果不好就不納入。
- **規格路徑新增兩步**〔共識：D306〕：
  - 名詞和資料：有型別的定義，包括欄位、型別、單位、範圍、精度、列舉。決策表的 domain、公式的輸入、Scenario 的數值都引用同一份定義。
  - 公式和判斷：Formula 和 Predicate 共用一套 Expression，Predicate 是回傳 Boolean 的 Expression。四捨五入和精度寫在公式上。invariant 的內容可以寫成 Predicate。公式只定義一次，其他地方用引用。
- **調整三步**〔共識：D306〕：
  - 條件：決策表可以引用名詞和公式，數值條件寫成區間。
  - 例子：Scenario 的數值綁到名詞，支援例子表。
  - 驗證：加上一致性檢查。例子拿去跑決策表和公式，結論不同是已知矛盾；公式求不出值是未完成；solver 不支援的證明是檢查沒有完成（2026-12-09 由 D360 補充讀法：只用在需要證明才算完成的檢查，宣告的主張證不出時只標證據層級）。
- **證據分四層，並標示層級**〔共識：D306〕：
  1. 結構正確。
  2. 例子求值一致。
  3. 抽樣性質：只能標成「抽樣通過」。
     - **從 expression 的定義產生**〔共識：D347〕：抽樣是 property-based testing，輸入產生器（依名詞的型別、範圍、精度、幣別，偏向門檻和區間端點附近）、自動推出的性質（結果在宣告範圍內、求值不出錯、每個 if 分支走得到、結構上的單調性）和縮小反例由定義自動產生；作者另外可以寫性質，包括兩次求值之間的關係型性質。能用第 4 層證明的升級成「證明」。產生器、自動推出的性質、縮小和關係型性質的求值照 D344 放在 `bedrock/expression`，公開 API 不提 SpecDesk；性質和 Rule 的對應、反例轉成的建議例子列留在 specdesk，見 [11](../domains/11-semantic-spec.md) §6、§7.4。~~API、撰寫格式、自動性質的完整清單和預算由 W-03 的設計定案〔待討論〕。~~ 2026-12-09：撰寫格式由 D361 定下，提示的歸類由 D360 定下，自動推出的性質和反例的歸類見 11 §6〔共識：D360、D361〕；API 和預算的數值是實作細節。
  4. 證明：只限 solver 處理得了的片段；處理不了時~~回報未完成~~回報「檢查沒有完成」，不放寬〔推得：D312〕。這句的讀法由 D360 補充：只用在需要證明才算完成的檢查，宣告的主張證不出時只標證據層級〔共識：D360〕。
     - **證明能處理的片段擴大**〔共識：D345〕：W-03 加上三種證明能力：從名詞的範圍和型別算出公式、Predicate 值域的區間分析（sound，可能證不出、不會證錯）；線性算術（加減、乘以常數、比較）的判定程序；list 宣告了長度上限時，把 sum、篩選展開成固定長度的線性式。非線性（變數相乘等）和沒有長度上限的 list 仍回報「檢查沒有完成」。這三種是通用能力，照 D344 可以放進 bedrock，公開 API 不提 SpecDesk。~~演算法、API 和放在哪個 subpath 由 W-03 的設計定案〔待討論〕。~~ 2026-12-09：公開的 API 在 `bedrock/expression`，格點、區間、有理數這些共用工具放在內部的 core，`bedrock/decision` 的方塊代數也用〔推得：D311、D345〕；演算法和 API 的細節是實作細節。上面「仍回報檢查沒有完成」由 D360 補充讀法：只用在需要證明才算完成的檢查，宣告的主張證不出時只標證據層級〔共識：D360〕。「求值不出錯」的證明只涵蓋除以 0 和超出宣告的範圍，位數上限不算進去，見 [11](../domains/11-semantic-spec.md) §6〔共識：D395〕。
     - **例子的強度**〔共識：D345〕：W-03 加上規格的 mutation 測試和例子列的來源標示，見 [11](../domains/11-semantic-spec.md) §6、§7.4；兩者都不改變上面四層的定義。
- **審查和交接**〔共識：D306〕：審查時從結構產生文字，和 statement 並排比對；交接的每一項證據都帶層級。
- ~~**具體格式和語法**〔待討論〕：名詞、公式、區間、例子表的格式和儲存位置，以及上面的檢查和既有的診斷、驗證依據怎麼對應，由 spike 決定。~~ 2026-12-07 由 D312 回答儲存位置、匯出、區間的檢查方式和診斷的對應（見下面「spike 的結論」）〔共識：D312〕。
  - ~~欄位層級的具體語法（JSON 的形狀、例子表的欄位、invariant 錨點怎麼引用 Predicate）在實作的工作項目裡提出，由 owner 確認〔待討論〕。2026-12-07 owner 決定了 W-03 設計的問題（D320–D335）；具體語法由基礎重構的設計（F-00）和 W-03 的設計提出〔待討論〕。~~ F-00 的部分（語意節點的檔案、名詞、以 ID 引用、Lifecycle 的元素格式、Scenario 的三段）2026-12-08 定下，見 D336–D342 和 [11](../domains/11-semantic-spec.md)、[21](21-relations.md) 標「推得」的段落；例子表、公式、決策表的格式和 invariant 錨點的 `predicate` 欄位 2026-12-09 照 [W-03 設計第三版](../research/w03-design-v3.md) 定下（D354–D368），見 11 §2、§6、§7.3、§8〔推得：D343、D354、D356、D358〕。
- ~~**和既有決定衝突時照既有決定**〔推得：D306〕：D306 定的是方向。§8.1 列的步驟、檢查和分類（例如「結論不同是已知矛盾」）和既有決定衝突的部分，在 spike 的結果經 owner 確認、記成新的決定之前，既有決定照舊，實作也照既有決定。~~ 2026-12-07 spike 的結果經 owner 確認，記成 D312–D314；衝突的部分照這三個決定，沒有被它們涵蓋的部分仍照既有決定〔共識：D312、D313、D314〕。
- ~~**spike 要回答的衝突**〔待討論〕：只列問題，還沒有結論。~~ 由 D312 回答第 1 到 5 題、D313 回答第 6 題（owner 在 2026-12-07 追加），spike 報告見 `docs/research/2026-12-07-order-payment-spike/README.md`〔共識：D312、D313〕。
  1. ~~例子表和 Gherkin 的限制：[11](../domains/11-semantic-spec.md) §2 和 D250 不支援表格和 Outline。例子表怎麼存、怎麼匯出？~~ 由 D312 回答：例子表存成結構化內容，每一列綁到名詞；匯出 Gherkin 時每一列展開成一個 Scenario，維持 D250 不支援表格和 Outline〔共識：D312〕。
  2. ~~數值區間和 D235 的有限 domain、11 §8 的笛卡兒積上限和完整性檢查：區間的完整性、重疊和缺口要用什麼規則檢查？~~ 由 D312 回答：每個條件獨立的區間用區間掃描；多個輸入互相組合時用 `bedrock/decision` 的 solver；沒有數值條件的表照舊用 D235 的有限 domain 和笛卡兒積上限〔共識：D312〕。2026-12-07 由 D326 修訂：檢查改用 `bedrock/decision` 的方塊代數，solver 只當交叉驗證和後援〔共識：D326〕。
  3. ~~名詞和資料，和 D267、D280、D270 的關係：dogfood 期間領域定義寫成 `definition: true` 的定義類 Rule，專用的定義資源等 dogfood 之後決定（D267 定了時機），資源模型暫時維持（D270）。~~ 由 D312 回答：名詞放在定義類 Rule（`definition: true`）的結構化內文，公式和 Predicate 放在一般 Rule 的結構化內文；不新增資源類型（維持 D270）；名稱在同一個 Feature 內不重複，跨 Feature 用 `{{ref}}` 的方式引用；專用的定義資源仍照 D267 在 dogfood 之後決定〔共識：D312〕。2026-12-07 由 D321、D324 修訂：名詞是獨立節點，公式和 Predicate 放在 Rule~~ 或 Clause~~（D336 之後只有 Rule），整個 Workspace 一個名稱空間，引用存內部 ID〔共識：D321、D324〕。
  4. ~~invariant 寫成 Predicate，和 D261（invariant 和 assertion 的連結延到 dogfood 之後）、D279（invariant 錨點算驗證依據的條件）的關係。~~ 由 D312 回答：invariant 錨點可以連到一個 Predicate；這時 D279 的「Lifecycle 的檢查有完成」換成「Predicate 在例子表上都成立，而且沒有已知矛盾」，顯示時照 D265 寫明實際的層級；和 Lifecycle assertion 的直接連結仍照 D261 延到 dogfood 之後〔共識：D312〕。
  5. ~~一致性檢查和四層證據，怎麼對應 D264 的驗證依據種類，以及 D265、D276 的四種診斷歸屬（例如已知矛盾會擋 G2）？「抽樣通過」是新的顯示類別。~~ 由 D312 回答：例子和公式、決策表、Lifecycle 不一致是已知矛盾；公式求不出值是未完成；solver 不支援的證明是檢查沒有完成；跨層缺口是未完成；「抽樣通過」不是 D264 的驗證依據種類，要算依據時由人在 review 接受；證據層級和依據種類分開標示〔共識：D312〕。公式在輸入都在範圍內時算出超出範圍的結果，是已知矛盾（D314）〔共識：D314〕。細節見 [11](../domains/11-semantic-spec.md) §7.4。
  6. 名詞和資料需不需要實體、關係和 aggregate 邊界？和 OpenAPI schema（16 章）、範例資料 schema（19 §4）怎麼共用？由 D313 回答：現在不擴充；單一 aggregate 內用 record 的 list 加上 sum、篩選和 Predicate，跨 aggregate 的檢查由組合層逐張切成 aggregate 求值；名詞是資料形狀的唯一來源，OpenAPI 的 component schema 和範例資料的 schema 由名詞產生資料形狀的部分，API 和範例資料各自的額外設定放在引用名詞的那一層；等 dogfood 出現「跨 aggregate、又必須在規格裡寫明」的 invariant 時再加上 `ref` 和 `forall`〔共識：D313〕。
     - D345 在 W-03 之後安排 spike，研究跨 aggregate 的 `ref`、`forall` 和外層引用；結果可能把 D313 的時機提前，要 owner 確認，在那之前 D313 照舊〔共識：D345〕。
       - 2026-12-15 S-01 的結論：D313 不變，時機照舊等 dogfood；單一 list 的量詞寫成筆數和 0 的比較，寫進 skill〔共識：D420〕。
     - 和 16 章、19 §4 的分工由 D317 調和：HTTP 介面的路徑、參數、狀態碼、序列化等細節仍以 OpenAPI 為準；領域資料的 component schema 由名詞產生、不手改；範例資料的 schema 引用名詞或由名詞產生的 schema〔共識：D317〕。
- ~~**格式的版本**〔共識：D312〕：名詞、公式、Predicate、例子表和區間的格式本身要有版本號，改變等於 Workspace 的 schema 改變，比照 D250（§8.2）。~~ 2026-12-07 由 D332 定下位置：bedrock 的格式各有版本號；Workspace 只存 `schemaVersion`，對應寫在 schema 政策；物件本身不帶版本〔共識：D332〕。
  - 2026-12-09 由 D366 修訂：`schemaVersion` 對應的是 SpecDesk 的結構化內文格式；bedrock 的格式各自匯出版本號，是編譯器的目標，bedrock 的格式改了只改編譯器，不是 Workspace 的 schema 改變〔共識：D366〕。
- ~~**實作還沒授權**〔推得：D306、D312〕：D312–D314 定的是格式和規則；實作排進哪個階段、什麼順序，由 owner 另外授權（[plan/phase-1](../../plan/phase-1.md)「之後的工作」）。~~ 2026-12-07 授權：排在恢復第 1 階段之前，先做基礎重構再做 W-03〔共識：D320〕。

### 8.2 共用和組合的分工

- **通用的部分放在套件裡**〔共識：D307〕：能共用的通用格式和分析能力放在套件裡。merifold、verdifold 和新的共用格式之間能共用就共用，不各自定義相容的 schema。
- **SpecDesk 自己的概念留在 SpecDesk**〔共識：D307〕：錨點、驗證依據的種類、readiness、Impact、覆蓋、證據層級的標示、留言串。
- **merifold 不碰資料**〔共識：D307〕：事件只用名稱或 ID 引用契約，不求值，維持 D305。
- **組合在 SpecDesk 做**〔共識：D307〕：把引用接起來、求值、一致性檢查、交接內容。
- ~~**和 D234 的關係**〔推得：D234、D307〕：D307 對通用格式採「能共用就共用」；D234 對 merifold 分析能力的其他準則照舊：需要 merifold 內部、依賴 Config 語法或修正既有契約的缺陷時才加進 merifold，其餘留在整合層，有第二個使用者或規模上的證據時再搬進 merifold。~~ 2026-12-07 由 D325 修訂：能力歸屬也依內聚判斷，不再用「需要 merifold 內部」「第二個使用者」的準則；和 specdesk 概念無關的通用分析放進 bedrock，搬進去的程式要達到 bedrock 的 coverage 和 mutation 門檻〔共識：D325〕。2026-12-08 由 D344 收緊：內聚之外，還要能寫成不用 SpecDesk 詞彙、參數化的通用 API，見 §9.1〔共識：D344〕。
- ~~**Expression 放在新的第三個共用套件**〔共識：D307〕：名詞和型別、Formula、Predicate 都在這個套件。這修訂了 §7.2 原本的「先不新增第三個公開套件」。~~ 2026-12-07 由 D310 修訂：Expression 放在 `bedrock/expression`〔共識：D310〕。
- ~~**新套件的位置**〔推得：D304、D307〕：和 merifold、verdifold 一樣放在這個 repo 的 `packages/`，是可以獨立使用、獨立發布的 npm 套件，不能依賴 specdesk app。~~ 由 D310 修訂：放在 `packages/bedrock` 的 `bedrock/expression` subpath，不另外建套件〔共識：D310〕。
- ~~**還沒決定的部分**〔待討論〕：剩下的兩項（verdifold 是否改用 expression、merifold 是否依賴它）由 W-03 的設計處理，不屬於基礎重構：~~ **原本還沒決定的部分**〔推得：D305、D307、D326〕：2026-12-09 照 [W-03 設計第三版](../research/w03-design-v3.md) §6.3 回答剩下的兩項。decision 不改用 expression 的運算式：分工維持「expression 算值、decision 選結果」，決策表的儲存格只做比對，數值來自 expression 算出的值、由 specdesk 組合；把算術搬進 decision 會讓 solver 失去現在能證明的片段；共用的是 core 的純量型別、十進位和格點。lifecycle 不依賴 expression（D307：事件只用名稱或 ID 引用契約）。原本的子項目：
  - ~~套件名稱。~~ D310：`bedrock/expression`。
  - ~~建立和首次發布的時機。目前沒有授權實作，也沒有授權發布。~~ 2026-12-07 依 D308 改成：套件在訂單付款 spike 開始時建立，直接在 `packages/` 建成獨立套件；發布照 D308 暫時不發布（§6.3）〔共識：D308〕。D310 再修訂成在 `packages/bedrock` 加上 `bedrock/expression` subpath，不發布。
  - verdifold 是否、何時改用這個套件。verdifold 既有的驗證契約和數值語意不放寬。D326 決定純量型別統一放在 bedrock 內部的 core，decision 原生支援 decimal 和 money，既有 `number`、`integer` 的語意不變〔共識：D326〕。
  - merifold 是否需要依賴這個套件。依 D307，merifold 只引用名稱，預設不需要。
  - ~~共用格式要有自己的版本號；格式改變等於 Workspace 的 schema 改變，比照 D250 對 merifold Config 的處理。~~ 由 D312 確認：格式本身要有版本號，改變等於 Workspace 的 schema 改變（§8.1「格式的版本」）〔共識：D312〕。版本號的位置由 D332 定下：在 bedrock 的格式和 Workspace 的 `schemaVersion`，物件本身不帶〔共識：D332〕。
  - ~~SpecDesk 的決策表（P1-20）是否改用共用格式。照 D112，第一次公開發佈前可以調整，但要排工作項目。~~
    - ~~D312 定了方向：數值區間的檢查交給 `bedrock/decision` 的 solver；格式要不要整個改用 decision 的 wire 格式仍待討論（§6.2）。~~ 由 D326 回答：改用 `bedrock/decision` 的決策表格式（§6.2）〔共識：D326〕。2026-12-08 由 D343 修訂：存 SpecDesk 的格式，分析時編譯成 `bedrock/decision` 的決策表格式（§6.2）〔共識：D343〕。

## 9. bedrock〔共識：見各條〕

### 9.1 合併成一個套件

- **一個 private 套件**〔共識：D310〕：merifold、verdifold 和之後的 Expression 合併成 `packages/bedrock`，名稱 `bedrock`（無 scope）、`private: true`。修訂 D304、D307、D308（§6.1、§6.3、§8.2）。
- **subpath 用功能名**〔共識：D310〕：`bedrock/lifecycle`（原 merifold 根入口）、`bedrock/lifecycle/vue`、`bedrock/lifecycle/schema.json`、`bedrock/decision`（原 verdifold）、`bedrock/expression`。
- **可以改 API，行為和語意不變**〔共識：D310〕：bedrock 只有 specdesk 用；改 API 時呼叫端一起改，decision 的精確數值語意和 lifecycle 的分析結果不變。
- **D305、D306 的分工照舊**〔推得：D305、D310〕：lifecycle、decision、expression 的分工和 §6.2、§8 相同，只是放在同一個套件的不同 subpath。
- ~~**Workspace 的格式不變**〔推得：D250、D310〕：Lifecycle 資源存的 Config 和改名紀錄（D287）的欄位名稱和值不變；合併只改 import 路徑和型別名稱。~~ 2026-12-07 由 D323 修訂：Lifecycle 改存 specdesk 自己的格式，Config 不再是 Workspace 格式，改名紀錄拿掉；`bedrock/lifecycle` 可以照 D310 調整〔共識：D323〕。
- **移除發布工具**〔推得：D310〕：private 套件不發布，發布用的 workflow 和工具刪除；打包後在 workspace 外安裝、匯入和執行的檢查保留。要恢復發布時從 Git 歷史找回（`docs/packages/README.md`）。
- **職責邊界**〔共識：D344〕：bedrock 只放對一般使用者有實質意義的通用能力（狀態機、決策表、運算式的格式、分析、求值和檢查），保留未來獨立發布的可能；上一條「bedrock 只有 specdesk 用」只說明目前的使用者，不是放寬邊界的理由。
  - SpecDesk 專用的東西不放進 bedrock：SpecDesk 節點的 ID 和引用、說明文字和中文 title、事件發動者這類 SpecDesk 的分類、錨點、覆蓋、驗證依據的種類、證據層級、readiness、Impact、MCP、診斷的 SpecDesk 分類（D265 的四種）等〔共識：D344〕。
  - 判準：一個能力要用 SpecDesk 的詞彙才說得清楚，就留在 SpecDesk；能寫成通用、參數化的 API（例如「只用指定的事件集合能不能到達 final」，而不是「只用使用者事件」），才可以放進 bedrock。這補充並收緊 D325 的內聚判斷（§8.2），和 D307、D343 一致〔共識：D344〕。
  - bedrock 的公開 API 和文件不提 SpecDesk；打包後在 workspace 外安裝、匯入和執行的檢查持續保留〔推得：D344〕。
- **specdesk 的 npm 發佈物**〔實作：`scripts/smoke-package.mjs`、`Dockerfile`〕：bedrock 是 specdesk 的 devDependency。CLI 執行時打包的 `src/` 模組用不到它，伺服器用的是 Nitro inline 進 `.output` 的程式，所以 specdesk 的 tarball 和容器映像都不帶 bedrock，也不依賴 registry。這取代 §6.3 的風險和待討論的打包方式。

### 9.2 命名和共用

- **內部的 core**〔共識：D311〕：共用的型別（`DeepReadonly`、`SourcePath`、`DiagnosticBase`）放在內部的 `src/core`，由各 subpath re-export，不公開 `bedrock/core`。D326 補充：純量型別也統一放在 core，decision 原生支援 decimal 和 money〔共識：D326〕。
- **前綴命名**〔共識：D311〕：兩個模組都有的名稱、和一邊獨有但是泛用詞的名稱加模組前綴（例如 `defineLifecycle`、`LifecycleDefinition`、`DecisionDefinition`、`evaluateDecision`）；已經帶模組領域詞的名稱不改（例如 `generateTestPlan`、`TestPlan`）。完整的對照表見 `docs/packages/bedrock-inventory.md`。不採用 namespace 物件。
- **diagnostic code 不加 namespace**〔共識：D311〕：71 個 code 和所有字串值維持原樣；只新增 `DecisionDiagnosticCode` 型別，`DiagnosticCode` 改名 `LifecycleDiagnosticCode`。
- **使用者看到的文字**〔共識：D311〕：specdesk 給使用者看的文字（訊息、i18n、MCP 和 HTTP 工具說明）裡的「merifold」改成 Lifecycle 的說法；RFC 和歷史文件照舊。
- **不合併的部分**〔共識：D311〕：Diagnostic 的值（severity、path）、budget、快照和凍結、圖演算法、結果型別和錯誤類別兩邊語意不同，合併會改變行為，所以不合併；理由見 `docs/packages/bedrock-inventory.md`。

### 9.3 decision 的 mutation gate

- **改成條件式的工作**〔共識：D315〕：bedrock 是 private、不發布（D310），verdifold 原本的發布 gate 暫時沒有發布可擋。SpecDesk 開始實際使用 `bedrock/decision`（例如決策表接上它，§6.2、D312）之前，要先補測試，讓不算 timeout 的 mutation 分數也 ≥ 90%。
- **目前的分數**〔背景〕：2026-12-07 完整執行的結果，算 timeout 是 90.52%，不算 timeout 是 89.56%（4845／5410），見 `docs/packages/README.md` 的「Mutation testing（D311 和十進位搬移之後）」。
- ~~**計畫上的位置**〔推得：D315〕：這是「決策表接上 `bedrock/decision`」那個工作項目的前置條件，不是現在要做的工作（[plan/phase-1](../../plan/phase-1.md)「之後的工作」）。~~ 2026-12-07 改成 W-03 的第一個工作項目 W-03a，照 D320 排在基礎重構之後（[plan/phase-1](../../plan/phase-1.md)「恢復第 1 階段之前」）〔推得：D315、D320〕。
- **expression 的 mutation**〔共識：D325〕：`bedrock/expression` 加進 mutation 的 target，門檻 90。

## 10. 相依套件的 supply-chain 設定〔共識：見各條〕

- **採用的設定**〔共識：D316〕：specdesk 的 `pnpm-workspace.yaml` 採用 `minimumReleaseAge: 4320`、`trustPolicy: no-downgrade`、`blockExoticSubdeps: true`。
- ~~**`strictDepBuilds` 另開 PR 試**〔共識：D316〕：要列出允許 build 的套件，並用 CI 驗證。~~ 2026-12-07 試過，由 D319 修訂：在 specdesk 的設定下不生效，不採用〔共識：D319〕。
- **試驗的結果**〔背景〕：2026-12-07 用 pnpm 10.34.4 在暫時的 workspace 做對照實驗。esbuild 的 postinstall 執行後會把 `bin/esbuild` 換成二進位檔，用這一點判斷 script 有沒有執行。
  - `sharedWorkspaceLockfile: true` 時行為和文件一致：`strictDepBuilds: true` 而沒有列出 esbuild 時，安裝失敗（`ERR_PNPM_IGNORED_BUILDS`）；列進 `onlyBuiltDependencies` 時 script 執行；列進 `ignoredBuiltDependencies` 時安裝通過、script 不執行。
  - `sharedWorkspaceLockfile: false`（specdesk 的設定）時，安裝一律通過，script 一律沒有執行：`strictDepBuilds` 開或關、清單放在 `pnpm-workspace.yaml`、`package.json` 的 `pnpm` 欄位或 `.npmrc`、相依套件在 root 或子專案，結果都一樣。specdesk 的乾淨 clone 也一樣：只加 `strictDepBuilds: true`、不列清單，`pnpm install --frozen-lockfile` 照樣通過。
  - `ignoredBuiltDependencies` 在這個模式下只有一個作用：清單裡的套件不會出現在 `pnpm ignored-builds` 的回報。
  - 三份 lockfile 裡有 install script 的套件只有 esbuild（root、`packages/`）和 vue-demi（root），`packages/bedrock` 沒有。只在其他平台安裝的套件裡，fsevents 的 tarball 沒有 install script，也沒有 `binding.gyp`。
  - pnpm 11 不認 `onlyBuiltDependencies`、`ignoredBuiltDependencies`，改用 `allowBuilds`，而且會在 `pnpm-workspace.yaml` 寫進 `allowBuilds` 的佔位值。
- **改用審查清單和 CI 檢查**〔共識：D319〕：
  - 審過、不需要執行 script 的套件列在 `pnpm-workspace.yaml` 的 `ignoredBuiltDependencies`，每一項用註解寫理由；這份清單是唯一的來源。目前是 esbuild 和 vue-demi。
  - CI 對 workspace 的每個專案檢查：有 script 卻不在清單裡的套件讓檢查失敗，要先審查 script 是否需要，再加進清單；清單裡已經沒有任何專案需要的項目也讓檢查失敗。
  - 改回共用 lockfile 或升級 pnpm 時，重新評估是否加上 `strictDepBuilds`，pnpm 會原生採用同一份清單；pnpm 11 改用 `allowBuilds`，升級時檢查要先改格式。
- **檢查的實作**〔實作：scripts/check-ignored-builds.mjs〕：比對 `pnpm ignored-builds` 的回報和掃描 `node_modules/.pnpm` 找到的有 script 的套件；pnpm 的版本和 `packageManager` 不同時也失敗。在 CI 的 static job（每次都跑，不受變動範圍判斷影響）和 `pnpm check` 執行。
- **不採用的設定**〔共識：D316〕：deviltea-labs 的 `shellEmulator` 和 `nanoid` override 不採用。
- **放在這一章**〔推得：D316〕：這些是 repo 開發和建置時解析相依套件的設定，影響 npm 發佈物和容器映像的內容，所以和打包放在同一章；25 章只談部署平台。
- 實作分成兩個 PR：前三項設定一個（#118），`strictDepBuilds` 的試驗和改用的審查清單檢查一個（[plan/phase-1](../../plan/phase-1.md) 的 W-04）〔推得：D316、D319〕。
