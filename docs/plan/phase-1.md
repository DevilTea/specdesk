# 第 1 階段：語意規格和共用機制

[← RFC 索引](../rfc/README.md)

- 狀態：**owner 已確認並授權（2026-12-03）**。計畫起草時的待決問題都已決定（D240–D249），相關章節的草案都已確認（D250）；`@deviltea/merifold@0.2.0` 已在 2026-12-03 發布，D240 的等待條件已經滿足。同日架構審查後追加 D260–D270，部分工作項目要把修訂後的規則納入範圍才開始（見「架構審查的影響」）。
- 暫停：2026-12-07 起，剩下的工作項目等「恢復第 1 階段之前」的工作（基礎重構 F 和 W-03）全部完成才繼續（owner，2026-12-07；D320）。同日 owner 確認 D320–D335，部分已 merge 的項目要在 F 裡照新格式改寫，見「恢復第 1 階段之前」。2026-12-08 owner 確認基礎重構的設計（D336–D342），F 的拆分和驗收照新的表；同日依 D345 在 W-03 之後加上 S-01 spike，也排在恢復之前。2026-12-09 owner 確認 W-03 設計第三版（D354–D368），P1-16、P1-25、P1-26 整項在 W-03 做完（D363）。
- 範圍：[26](../rfc/cross-cutting/26-packaging-migration.md) §2 第 1 階段那一列（D111、D113、D233），加上 D231–D235：選用的 Lifecycle 資源、模型管順序 Rule 管條件、merifold 和 specdesk 的分工、決策表；以及 D240–D246 的決定；以及架構審查後的 D260–D270 裡影響第 1 階段的部分（D260–D267、D270），和之後補上的 D271–D275。
- 開工前先確認草案（26 §2）：這份計畫依賴的章節段落（[11](../rfc/domains/11-semantic-spec.md) §2、§6、§7、§8，[21](../rfc/cross-cutting/21-relations.md) §2、§5，[18](../rfc/domains/18-handoff.md) §2.1，[20](../rfc/cross-cutting/20-storage-identity.md) §2、§3，[24](../rfc/cross-cutting/24-mcp-skills.md) §1）已在 2026-12-03 確認（D250）。
- 每個工作項目的依據以 RFC 為準；實作時發現 RFC 沒寫或互相矛盾的地方，停下來提出 RFC 的修改，不自己發明規則。

## 結束條件

26 §2 的結束條件是「~~spec-tool 的功能都有了~~ 涵蓋 spec-tool 的使用情境（D335），specdesk 可以管理自己的規格，開始重新撰寫 specdesk 自己的語意規格（§3）」。D233 另外要求重寫時就能用 Lifecycle。D240 規定結束條件等 merifold 0.2.0 發布；0.2.0 已在 2026-12-03 發布（deviltea-labs#117），所以 Lifecycle 的項目都不再被擋住。拆成以下可以執行的驗收，SQLite 和 PostgreSQL 兩邊都要跑，`pnpm check` 通過：

1. **涵蓋 spec-tool 的使用情境**（D113、D335；原本寫「spec-tool 的功能都有了」）：spec-tool 的每個案例都有對應的處理（保留、改寫或不搬），不要求和 spec-tool 的行為一致，RFC 和 spec-tool 衝突時以 RFC 為準。下面兩點照這個原則讀，並照 F 之後的新格式改寫：
   - spec-tool v1 的每個單元測試都有對應：搬過來的回歸測試，或標明「不適用」並寫出 D153 的理由（例如全域 revision、根目錄鎖檔、不保證 crash-atomic 的寫入）。對照表放在測試旁邊，搬過來的測試全部通過。
   - 功能清單逐項有測試：~~六種節點~~ 節點種類（D336 之後是 Story、Feature、Rule、Scenario，加上名詞和 Lifecycle）、三種關係和允許的目標種類、工具配發的 UUIDv7、Gherkin 的步驟順序限制（D331 之後由三段步驟的結構保證）、結構驗證、spec-tool 錯誤碼在 specdesk 的對應診斷、Gherkin 匯出（`@spec:id:`、`@spec:demonstrates:` 兩種 tag；例子表的列另外有 `@spec:examples:`，D321）。
2. **specdesk 可以管理自己的規格**（26 §3）：用暫時的 `SPECDESK_HOME` 和暫時的 repo，跑完下面這條演練，MCP 的部分用 Agent token，人的部分在 Workbench（瀏覽器測試）：
   1. 建立主題，用只含主題的變更集 merge（D143、D144）。
   2. 開變更集，一次批次寫入 Story、Feature 和它的 Rule、Scenario、~~Contract 和 Clause~~ 一個介面 Feature 和帶 `constrains` 的 Rule（D336）、一個名詞，加上一份 Lifecycle、錨點、一張決策表，同一批裡用暫時代號互相引用；`validate` 沒有錯誤。
   3. 人開阻擋性留言串，Agent 修改後標成 `ready`，人 resolve 並記錄 Decision；核准、merge、push。
   4. 第二個變更集修改被 Scenario 引用的 Rule：Impact 列出那個 Scenario；開影響確認串之前 merge 被擋，確認之後可以 merge。
   5. 等待時間過後（測試注入時鐘），歸檔落在歸檔分支。
   6. 對長期分支產生 Feature 的 Implementation Context：`pinned` 有 commit、`items` 分頁、`decisions` 讀得到已歸檔的 Decision、`lifecycles` 和 `readiness` 有內容。
   7. Gherkin 匯出能被 `@cucumber/gherkin` 解析。
3. **Lifecycle 和決策表能用在重寫 specdesk 的規格**（D231–D235）：試作的資料（`docs/research/2026-12-02-spikes/`）先轉成 11 §7、§8 的格式，再當 fixture，結果和試作的紀錄一致：
   - 變更集的 Lifecycle（slice A 的最終模型）和它的 Rule：`define()` 有效，錨點沒有解析不到的，每個條件事件都有 condition Rule。
   - D219 之前的變體：`escapeHatch` assertion FAIL，最終模型 PASS；D218 之前的變體：`define()` 出現 dead end 的 warning。整合層 lint 的輸出和試作紀錄（`out/a-07-final.lint.txt`、`out/a-variant-pre-D219.escape.txt`）逐行一致，名稱照轉換後的格式對照（D337 之後是標出的項目對回元素的 `key` 之後相同，列出的順序不比）。
   - 空的狀態機被 lint 標出來，訊息照 D260 改成「不需要 Lifecycle，改寫成 Rule（或決策表）」（試作的 `slice-c` 輸出寫的是舊的「改寫成 Contract／Clause」，只比對有沒有標出來）。
   - git 失敗分類表拿掉 D237 的規則時，檢查器找出 push 的 `staleLease`、`refLocked` 兩個缺口；專案狀態 × 操作表找出的沒答案組合和試作一致（試作本來就寫成決策表，D262 之後這張權限類的表以決策表為權威）。
   - 依事件效果的覆蓋對 slice A 的最終模型產生 52 個案例，加上 `compact` 是 40 個（全部可達邊覆蓋加上 `compact` 是 160 個，0.2.0 不加 `compact` 是 188 個）。D337 之後比對案例數和涵蓋的事件效果，同樣長度的見證路徑可以和試作的紀錄不同（slice A 有 10 條）。compact 之後的 40、160 只在 fixture 上比對，兩種命名的等價比 compact 之前的數字（D351）。
   - 改一個狀態名稱（試作的 C2）：~~模型、錨點、決策表條件、`eventPath` 在同一個交易裡一起更新；~~ D323 之後改名只改元素的 `key`，錨點、決策表條件、`eventPath` 存 ID、不需要改寫；改名後的舊模型和新模型比較的結果是「相同」，全部可達邊覆蓋加上 `compact` 的 160 個案例都沒變。
   - 新增一個排序條件（試作的 C3）：用 `alignment: 'project'` 比較的結果是「相同」，68 個案例都沒變。

## 起點

以 main `c0e4a90d`（2026-12-03）為準：

| 區域 | 現況 | 第 1 階段 |
| --- | --- | --- |
| 儲存引擎 `src/persistence/` | revision CAS、交易日誌、軟刪除、schemaVersion 1；只登記了 Workspace manifest 一種資源 | 登記語意節點、Lifecycle、主題、範例資料、Asset 的集合；跨資源的批次寫入走既有的交易日誌 |
| 分類對應 `src/platform/change-sets/categories.ts` | 只有 `workspace` → `config`；對不到分類的資源一律拒絕寫入 | 新資源各自登記：語意節點和 Lifecycle → `semantic`（D243）、主題 → `topic`、範例資料 → `fixture`；Asset 照 D154 另外處理 |
| 變更集、核准、merge `src/platform/change-sets/`、`src/platform/git/`、`src/server/projects/` | 完整；合併前限制裡「阻擋性留言串」「影響確認」兩列視為通過（D187） | 兩列改成實際檢查；「merge 之後的結果通過全部驗證」加上語意圖和引用的檢查；P1-32 的修正 |
| 資料庫 `src/platform/database/` | 帳號、專案、職責、token、變更集、核准、操作紀錄 | 新增留言串、訊息、mention、收件匣、影響確認的資料表；衍生索引放資料庫或記憶體由實作決定（D72：可重建） |
| MCP `src/mcp/tools.ts` | 16 個工具：身分、變更集、Workspace 設定 | 加上語意節點、Lifecycle、主題、範例資料、Asset、Review、Impact、交接、`validate` |
| Workbench `app/` | 平台管理、專案、成員、職責、token、分支、變更集清單和詳細頁（核准、merge、衝突、差異） | 語意規格的三種畫面、Lifecycle 和決策表的檢視、主題、範例資料、Asset、留言串、收件匣；變更集頁加上 Impact 和影響確認 |
| 語意模型、Review、交接、Asset 的程式碼 | 版控裡沒有；uiux 的 Review、Handoff、Asset 在 `.reference/`（D188） | 照 RFC 重寫，需要時參考快照 |
| spec-tool | 不在 `.reference/`；原始碼在 deviltea-labs（GitHub `DevilTea/deviltea-labs`）的 `packages/spec-tool`，調查基準 c153b6b，15 個單元測試檔約 3,650 行 | 搬模型層的測試當回歸基準（D113）；鎖、日誌、staging 相關的不搬（D153）。取得方式：在 deviltea-labs 的 clone 裡執行 `git archive c153b6b packages/spec-tool \| tar -x -C <specdesk>/.reference/spec-tool-c153b6b`（先建立資料夾；`.reference/` 不進版控） |
| merifold | 不是相依套件；試作用 0.1.0。0.2.0 已在 2026-12-03 發布（deviltea-labs#117，加上 `renameConfig`、`alignment: 'project'`、`{ kind: 'effects' }`，D234）；試作的證據在 deviltea-labs 的 `research/specdesk-lifecycle-spike/` | 固定依賴 `@deviltea/merifold@0.2.0`。之後 merifold 的 Config 格式改變算 Workspace 的 schema 改變，發佈前照 D112 調整。折疊、細化、只用使用者事件的檢查、錨點和外殼留在 specdesk（D234），從試作的 `fold.mjs`、`escape.mjs` 開始改寫 |
| 試作的資料和原型 | `docs/research/2026-12-02-spikes/` 的 `spike-lifecycle/`、`spike-rules/`（模型、Rule、決策表、`lib/*.mjs`） | 格式是試作用的，要先轉成 11 §7、§8 的格式（例如狀態敘述從 Config 搬到外殼、不符合 camelCase 的名稱改名、決策表引用 Lifecycle 的條件拿掉 `domain`），再當 fixture；`lib/` 只當參考，照 RFC 重寫 |
| 測試 | 約 90 個測試檔，涵蓋第 0 階段 | 每個工作項目附上自己的測試；P1-31 加上端到端驗收 |

## 工作項目


| 編號 | 工作 | 依據 | 驗收 | 依賴 |
| --- | --- | --- | --- | --- |
| P1-01 | **語意節點的儲存和驗證**：Story、Feature（內嵌 Rule）、Contract（內嵌 Clause）、Scenario 的 JSON schema 和集合；Gherkin 步驟用不帶語言的關鍵字；`motivates`、`demonstrates`、`constrains` 的目標種類；`notes`；「不需要 UI」欄位；分類登記成 `semantic`；寫入時就拒絕的錯誤 | D59、D66、D69、D84、D153、D165、11 §2–§4；寫入錯誤是 11 §2、D250 | 步驟順序不合法、關係目標種類不對、重複關係在寫入時拒絕（D250）；寫入照 revision CAS；寫到語意節點的變更集算 `semantic` 分類 | 第 0 階段 |
| P1-02 | **spec-tool 回歸基準**：從 deviltea-labs 取得 spec-tool c153b6b 的原始碼（見起點），搬 v1 模型層的單元測試和 fixture，改寫成打 specdesk 的寫入和讀取介面；建立逐案對照表（[對照表](../../tests/spec-tool-regression.md)，2026-12-16 搬到測試旁邊） | D113、D153 | 結束條件 1 | P1-01、P1-03（可以先寫對照表） |
| P1-03 | **批次寫入工具和聚焦的讀取工具**：一次呼叫一組操作（建立 Feature 連同 Rule、搬移 Rule、調整關聯），同一個交易；讀單一節點、大綱、搜尋。寫入只透過 MCP（D9：規格內容由 Agent 撰寫），HTTP 只提供 Workbench 用的讀取；衝突中的資源要帶目標版本的 `expectedRevision`；同一批裡用暫時代號互相引用 | D9、D67、D54、D122、D223、D230、24 §1；暫時代號是 24 §1、D250 | 一批操作中任一個失敗，整批都沒有寫入；崩潰後依交易日誌復原；沒有 `semantic.write` 的 token 看不到寫入工具；代號重複或沒有定義時整批拒絕，回應附上代號 → ID 對照表。P1-01 review 留下的條件：寫入一律經過 `nodes.ts`（內嵌 ID 由工具配發、沒有 `id` 的是新節點、整份取代時省略沒有刪除的節點拒絕 `semantic.embedded_node_omitted`、已刪除的照原樣保留）；搬移 Rule 不是刪除（來源不留刪除標記，ID 不變），兩個方向、兩個 Feature 互換、Rule 和 Clause 互轉都不受呼叫端的操作順序影響（儲存引擎以整批寫入之後的狀態檢查）；互轉之後其他節點指向它、種類不再允許的關係不擋寫入（11 §2〔推得：D110、D250〕：只拒絕這次新加的關係，新加以節點判斷）；兩個檔案有同一個內嵌 ID 時兩邊都寫得進去，可以用 `owner` 指定、直接拿掉其中一份（D255）；單一關係、一批的關係目標和 `expectedRevisions` 有上限；讀取略過讀不懂的檔案並列在 `diagnostics`；100 個操作、幾百個節點的一批量過，種類解析的成本不隨寫到的資源數倍增（一批共用一份讀取） | P1-01 |
| P1-04 | **衍生索引和引用驗證**：關聯和結構性引用的反向索引（可重建）；目標存在、種類、重複的檢查；目標不存在擋 merge，已軟刪除只警告；接進合併前限制和 `validate` | D95、D110、D58、D72、21 §2–§4、22 §3 | 引用不存在的目標時 merge 被擋、寫入照樣成功；指向已軟刪除資源只出現警告；刪掉索引後重建的結果相同 | P1-01、P1-03 |
| P1-05 | **Rule、Clause 之間的文字引用**（必做 1）：statement 裡的 `{{ref:<內部 ID>}}` 解析成結構性引用，進衍生索引、Impact 和失效檢查；只有讀取單一節點和 Workbench 換成顯示文字，大綱和搜尋回傳原始的 statement（D272）；跳脫和近似標記照 D273 | D95、D110、D147、D243、D258、D259、D272、D273；解析和顯示是 21 §2、D250 | 引用到不存在的 Rule 時 merge 被擋；被引用的 Rule 改了，引用它的 Rule 出現在 Impact 裡 | P1-03、P1-04 |
| P1-06 | **Gherkin 的最小匯出**（必做 3）：API 依 Feature 或 Contract 匯出手寫 Scenario、`@spec:id:` 和 `@spec:demonstrates:` 兩種 tag、選關鍵字語言；加上 `@cucumber/gherkin` devDependency 做解析測試 | D59、D66、11 §2 | 匯出結果能被 `@cucumber/gherkin` 解析；tag 的寫法和 spec-tool 相同；關鍵字語言可以切換 | P1-01 |
| P1-07 | **Asset**：上傳、替換、軟刪除；有任何一個內容分類的撰寫權限就能寫；列出沒有引用的 Asset；替換後引用方算受影響；Asset 的檔案需要 0 位核准；單檔大小上限是平台設定，不用 Git LFS | D31、D115、D154、D249、20 §8 | 只有 `topic.write` 的 token 也能上傳；替換後同一個 ID 的內容更新；沒有引用的 Asset 出現在清單裡；只改 Asset 的變更集 0 位核准就能 merge（仍然要「merge 變更集」權限）；引用 Asset 的節點照常需要核准；超過大小上限的上傳被拒 | 第 0 階段 |
| P1-08 | **範例資料**：具名 JSON 資料集、軟刪除、Scenario 引用（結構性引用）；分類 `fixture`；schema 驗證留到第 4 階段 | D91、D114、19 §4 | Scenario 引用已軟刪除的範例資料時出現警告；範例資料不屬於任何 Partition | P1-04 |
| P1-09 | **主題**：標題、想法簡述、user story 草稿、參考資料（`links` 欄位放 https 連結，截圖和手繪稿用 Asset，10 §2）；進行中、已封存；語意節點用 `derivedFrom` 指向主題（加上 `derivedFrom` 欄位，關聯見 21 §3；Impact 比對節點的 digest 時排除它，只改 `derivedFrom` 不算修改，D271）；分類 `topic` | D63、D64、D65、D143、D144、D271、10 §2–§4、21 §3、§5 | 只含主題的變更集預設不需要核准就能 merge；主題不算受影響（D147） | P1-04、P1-07 |
| P1-10 | **Review 留言串**：四種狀態、錨點（`node`、`topicId`、`changeSetId`、`resourceId`）、每則訊息記錄看到的版本、阻擋性、定案權限的判斷、發起人 resolve 自己的留言串；合併前限制的「阻擋性留言串」一列改成實際檢查 | D32、D73、D77、D122、D125、D126、D153、D155、D167、27 §2–§3 | Agent 只能標成 `ready`；人開的阻擋性留言串在 `open`、`ready` 時都擋 merge；長期分支內容上的留言串不擋 merge | P1-01、P1-09 |
| P1-11 | **歸檔和 Decision**：resolve 時記錄 Decision；等待時間內可以修改或撤回；系統歸檔變更集定期 merge 到歸檔分支，只新增歸檔路徑下的檔案，trailer `Specdesk-Kind: archive`；讀取時合併資料庫和歸檔分支；單則訊息和每次歸檔的大小上限（數值在實作時決定，D74） | D73–D76、D99、D128、D290–D292、27 §4 | 違反任一條件的留言串留在資料庫、標出原因並自動重試（D290）；三個歸檔設定欄位生效（D291）；管理者可以標記刪除任何訊息（D292）；同一批超過上限時拆成多個 commit；歸檔後只能用新的紀錄標記刪除 | P1-10 |
| P1-12 | **mention 和收件匣**：mention 成員或職責、收件匣和未讀數量 | D150、27 §5 | mention 職責時，擁有它的每個成員都收到；已讀後未讀數量減少 | P1-10 |
| P1-13 | **Impact 和語意 diff**：從衍生索引計算受影響的一方（`governedBy` 兩個方向、`derivedFrom` 不算、只改 `notes` 不算；之後補上的只改順序（D254）、只改 `derivedFrom`（D271）也不算）；`get_impact`、`get_changes`；變更集頁隨時可以查；內嵌的 Rule、Clause 以節點為單位 | D95、D147、D165、D247、D254、D271、21 §5 | 改 Rule 時，`demonstrates` 它的 Scenario 受影響；只改 `notes` 時沒有受影響的資源；主題不出現在受影響清單裡；改 Feature 裡的一條 Rule 時，只有引用那條 Rule 的一方受影響 | P1-04 |
| P1-14 | **影響確認串**：每個受影響分類一串、自動 mention 定案職責、兩種結果由系統判斷、不能 dismiss、再寫入時開新的一串；合併前限制的「影響確認」一列改成實際檢查 | D148、D149、D151、D152、D247、27 §3.1、22 §3 | 結束條件 2 的第 4 步；確認後上游再被修改，自動開新的一串，舊確認標示「已被之後的修改取代」；某個受影響分類沒有人有定案權限時擋 merge | P1-10、P1-12、P1-13 |
| P1-15 | **覆蓋計算**（必做 2）：測試依據覆蓋照 D264：每條 Rule、Clause 至少有一個被接受的驗證依據，回報依據的種類（Scenario、測試案例、通過檢查器的決策表、invariant 錨點、人在 review 接受的其他依據）；permission Rule 的事件可達只顯示「事件可達」；標成領域定義的 Rule 不算（D267）；檢查標示寫出實際檢查了什麼（D265）；追溯矩陣的欄位；追溯矩陣和 G2 共用同一份計算。「人接受的其他依據」照 D278 用 Decision 記錄，領域定義的標示照 D280 | D84、D90、D142、D250、D264、D265、D267、11 §2、§6 | 錨定在事件或狀態上的 invariant Rule，錨定處出現在衍生路徑上、Lifecycle 檢查通過時算進覆蓋，顯示成「衍生路徑的證據」；permission Rule 只有事件可達時不算覆蓋，顯示「事件可達」；通過檢查器的決策表算進覆蓋；condition、data Rule 沒有其他依據時是覆蓋缺口；每一列回報依據的種類；預設設定下覆蓋不足不擋 G2；檢查標示不改變覆蓋算不算通過 | P1-04；invariant 錨點要 P1-18，判斷錨定處在不在衍生路徑上要 P1-22（依事件效果的衍生路徑）；決策表要 P1-20；檢查標示的來源要 P1-20、P1-21 |
| P1-16 | **交接的核心、G2 框架、`readiness`**（2026-12-09：整項在 W-03h1、W-03h2 做完，D363）：語意節點和 Lifecycle 範圍的 Implementation Context（展開規則第 0、1 步、動機 Story 的摘要）、`pinned`、分頁、`decisions[]`、`fixtures[]`、`unresolved`；G2 的核心檢查項目；讀取交接照讀取的專案狀態規則（29 §8）。`readiness` 的診斷標明 D265 的四種（未完成、檢查沒有完成、已知矛盾、覆蓋缺口）：已知矛盾列進 `blocking`，人用綁定節點 digest 的 Decision 豁免後不擋，節點內容改變時豁免失效；每一項證據帶種類、主張和假設（D265）；交接寫明結構化內容是權威（D261）。正式交付的閘門留到第 6 階段，第 1 階段只驗 `readiness` | D78、D84、D93、D110、D126、D156、D236、D247、D261、D265、18 §2、§2.1、01 §3、11 §7.4、29 §8 | 從變更集產生的交接標明「未核准」；範圍內有開著的阻擋性留言串時 `readiness.blocking` 不是空的；範圍內有 unique 下矛盾的決策表時 `readiness.blocking` 不是空的，記錄豁免的 Decision 之後不再阻擋，改了那條 Rule 之後又出現；未完成和檢查沒有完成只出現在 `advisory`；`pinned` 的 revision 或節點 digest 不一致時標為過期；設定中和未初始化的專案拒絕讀取交接 | P1-04、P1-08、P1-11、P1-15、P1-20 |
| P1-17 | **Lifecycle 資源**：`semantic/lifecycles/<id>.json`，merifold Config 加外殼（主體、事件的 title 和發動者和是否條件事件、狀態的敘述和是否過渡步驟、折疊設定）；`define()` 的 error 擋寫入；說明欄位只放外殼；名稱的三個不重複範圍；檢查的預算；批次寫入和讀取工具支援 Lifecycle；加上 `@deviltea/merifold@0.2.0` 相依（固定版本） | D231、D232、D234、D241、D243、11 §7.1–§7.2 | `define()` 無效的模型寫不進去；warning 和 assertion 結果出現在診斷裡；名稱不是英文識別名稱、或 `model` 裡帶說明欄位時拒絕；只改外殼的說明時 digest 不變；超過預算時寫入成功並出現「檢查沒有完成」 | P1-03 |
| P1-18 | **錨點和 condition Rule**：Rule、Clause 的 `anchors`，四種種類和允許的目標；兩層的目標解析；進衍生索引和 Impact；條件事件沒有 condition Rule 時產生診斷 | D95、D110、D231、D232、D242、11 §7.3、21 §2 | 不允許的種類 × 目標在寫入時拒絕；Lifecycle 存在但事件名稱不存在時算「目標不存在」，擋 merge；刪掉還被引用的名稱時寫入成功、merge 被擋；改 Lifecycle 時錨定它的 Rule 出現在 Impact 裡 | P1-04、P1-17 |
| P1-19 | **整合層的檢查和檢視**：空的狀態機（訊息照 D260：不需要 Lifecycle，改寫成 Rule 或決策表）、過渡步驟只有一種結果、只用使用者無條件事件到不了 final（只檢查有 final 的模型）、事件和狀態缺用語；折疊檢視和非決定性；每個 member 的狀態圖、可用事件表；診斷標明 D265 的種類。跨模型的 guard 檢查（D263）不在這裡，另外是 P1-33 | D234、D241、D260、D265、11 §7.4–§7.5 | 結束條件 3 的前三點（slice A 和兩個變體、空的狀態機） | P1-17、P1-18 |
| P1-20 | **決策表**：Rule、Clause 的選用內文；寫入時拒絕表格本身的不一致；檢查器（完整性、宣告不可能的組合、矛盾和重疊、到不了和不會生效的規則）；條件引用 Lifecycle 的 member（domain 從 Lifecycle 算）；笛卡兒積的上限；condition Rule 的 `guards[]` 和「發生、不發生都有規則產生」的檢查。權限類的「狀態 × 操作」表寫成決策表時以決策表為權威（D262），不需要另外的程式；缺口只回報可達的組合（D263）在 P1-33 做 | D232、D235、D241、D262、11 §8 | 結束條件 3 的決策表兩點；引用不存在的 Lifecycle 狀態照 D110；三種 hit policy 各有測試；超過上限的表拒絕寫入 | P1-01；和 Lifecycle 的連結要 P1-18 |
| P1-21 | **手寫 Scenario 的 `eventPath` 和重放**：Scenario 選填事件序列，從模型的初始狀態重放，走不通時產生診斷；重放成功時在它 `demonstrates` 的 Rule 的 Scenario 格加上檢查標示（D265 之後標示寫出實際檢查了什麼，顯示由 P1-26 處理） | D231、11 §6、§7.5 | 改模型讓某條 `eventPath` 走不通時，那個 Scenario 出現診斷 | P1-17 |
| P1-22 | **從模型衍生 Gherkin 和測試路徑**：依事件效果的覆蓋；Given、When、Then 照 11 §7.5 的對應；tag 用 `@spec:lifecycle:`、`@spec:path:`，輸出到另一個檔案；不儲存；數量上限；匯出和讀取工具提供 | D231、D234、11 §7.5 | 結束條件 3 的 52 個案例；衍生的 Scenario 能被 `@cucumber/gherkin` 解析，路徑相同時 tag 相同 | P1-06、P1-17 |
| P1-23 | **Lifecycle 的原子改名**：member、狀態、事件名稱；`renameConfig` 改模型，依它回傳的 `changes` 在同一個交易更新外殼、錨點、決策表條件、`eventPath`；`renameConfig` 失敗時整批拒絕 | D57、D234、11 §7.6、20 §3 | 結束條件 3 的改名；改名中途崩潰時依交易日誌復原，不留下一半的引用 | P1-18、P1-20、P1-21 |
| P1-24 | **Lifecycle 在 Impact 裡的行為差異**（2026-12-15 實作完成，#182）：`compareBehavior` 的結果附在 Impact 和影響確認的讀取上，不縮小受影響的範圍；新增名稱時用 `alignment: 'project'`（保守擴充）；~~改名時先對舊模型套用同樣的改名~~ 元素以 ID 對齊，改名只改 `key`，不需要先套用改名（D323）；測試路徑的影響用 `analyzeTestPlanImpact` | D147、D234、D243、D323、21 §5 | 只改事件 title 時行為差異是「相同」，但錨定的 Rule 仍然受影響；只改元素的 `key`（改名）時行為差異是「相同」，刪掉一個元素、再加一個同 `key` 的新元素算差異（D323）；刪掉一個轉換時列出見證路徑和落在上面的錨點 | P1-14、P1-18 |
| P1-25 | **交接的 Lifecycle 內容**（2026-12-09：整項在 W-03h3 做完，D363）：`lifecycles[]`（digest、可用事件表、錨點、衍生路徑、assertion、診斷）；每一項分析結果附上固定的假設說明（D263）；assertion 標成必要或探索性，只有必要 assertion 的 FAIL 算已知矛盾（D265；標示放在外殼的 `assertions`，沒標示算探索性，D277；2026-12-07 由 D323 改成 assertion 元素上的必填標示，沒有外殼）；從錨點、決策表條件、`eventPath` 展開 Lifecycle，`{{ref}}` 只列參照（D324 之後是片段陣列的引用）；Lifecycle 當交接範圍；`readiness` 的 Lifecycle 項目照 D265 的四種 | D84、D156、D231、D241、D263、D264、D265、18 §2.1、11 §7.4 | Feature 範圍的交接包含它的 Rule、Clause 錨定的 Lifecycle 和 Scenario 的 `eventPath` 用到的 Lifecycle；digest 列進 `pinned`；每一項 Lifecycle 分析結果都帶假設說明；必要 assertion 的 FAIL 列進 `blocking`，探索性 assertion 的 FAIL 列進 `advisory` | P1-16、P1-19；`derivedPaths` 要 P1-22（部分） |
| P1-26 | **語意規格的 Workbench 畫面**（2026-12-09：整項在 W-03i1、W-03i2 做完，D363）：大綱樹、追溯矩陣（Scenario 欄、Lifecycle 欄；依據的種類和檢查標示分開顯示，invariant 錨點標「衍生路徑的證據」、permission 錨點標「事件可達」，D264；檢查標示寫出實際檢查了什麼，例如「路徑在模型上重放成功」，D265）、局部關聯圖；Lifecycle 的狀態圖、折疊圖、可用事件表；決策表和檢查結果 | D142、D116、D264、D265、11 §6 | 瀏覽器測試：從大綱樹打開 Rule，看到它的錨點和決策表；矩陣能用 Feature 篩選；沒啟用的模組不顯示欄位；畫面上沒有籠統的「經過檢查」字樣 | P1-15、P1-19、P1-20 |
| P1-27 | **協作的 Workbench 畫面**：主題、範例資料、Asset；留言串（狀態、阻擋性、Decision）；收件匣；變更集頁的 Impact、影響確認（兩組清單）、`readiness` | D116、D142、D148、D150、D151 | 結束條件 2 裡人的步驟都在 Workbench 完成 | P1-09 至 P1-14、P1-16 |
| P1-28 | **權限的內容分類**（2026-12-15 完成，#184；規則在各資源的工作項目已經做完，這次補矩陣測試；`{scope:"workspace"}` 錨點還沒做，owner 2026-12-15 決定先不做，見 handoff §1.2.9、§1.3）：新資源的分類對應、依權限列出 MCP 工具、Asset 的撰寫規則、各種錨點的定案權限 | D122、D130、D154、D167、D243 | 每個分類 × 撰寫、核准、定案的權限矩陣測試；沒有分類權限的 token 看不到也呼叫不了對應的寫入工具 | 各資源的工作項目 |
| P1-29 | **MCP 工具清單和 skill 內容**（結構化內文的部分 2026-12-14 在 W-03j，#168；其餘 2026-12-15 實作完成，#183）：第 1 階段的工具依 24 §1 分組；skill（英文）涵蓋語意規格撰寫、暫時代號、Lifecycle 和決策表的寫法、何時不用 Lifecycle（附上不該用 Lifecycle 的反例，D262）、次數和時間的寫法（預設用具名事件；Lifecycle 的部分要寫 D416、D417 的計數器指引：什麼時候可以寫成計數器 member、怎麼寫、上限狀態標 `final`、會歸零的計數器檢查到的是每一輪的上限、大小的指引和代價，見 11 §7.5「次數和時間」）、先查 Impact、主題和留言串的用法；語意規格分成兩份文件（D266）：撰寫方法（EARS 句型對應到錨點和 Rule、Design by Contract 對應到錨點的種類、粒度、每條需求要回答的失敗和例外問題、表示法的選擇、定義放在哪裡）和給 review Agent 和人用的審查準則（IEEE 29148 的品質特性）；寫法照 D260（Contract 的使用時機）、D261（結構化內容是權威）、D267（領域定義和非功能需求）；dogfood 期間修訂；發佈留到第 6 階段 | D19、D46、D67、D147、D144、D243、D260、D261、D262、D266、D267、D416、D417、24 §1–§2 | skill 提到的工具名稱都存在（測試檢查）；沒啟用的模組不列出工具；撰寫方法和審查準則是兩份文件，各自涵蓋 D266 列的項目 | P1-03 至 P1-25 |
| P1-30 | **D239 的確認測試**（2026-12-03 完成，#71；計畫當時沒有標，2026-12-17 補記）：個人 token 政策改成禁止後，token 選定的權限立即失效；改回允許後照常生效 | D239、D199 | 測試涵蓋禁止 → 允許兩個方向，和調低最長效期時撤銷（D199）的對照 | 無 |
| P1-31 | **端到端驗收**：結束條件 1–3，SQLite 和 PostgreSQL 兩邊。一起做：Workbench 的語意規格分頁可以在節點上開留言串（D422），結束條件 2 第 3 步的人在這裡開、第 6 步的 `decisions` 才讀得到那份 Decision；寫斷言時照 [handoff](handoff.md) §2.1 第 11 點列的讀法（D426）。兩種資料庫的跑法照 D430：端到端情境用子行程伺服器在兩邊各跑一次，畫面上的操作只在 SQLite 的瀏覽器測試跑，結束條件 1、3 不碰資料庫、跑一次；第 5、6 步照 D431 用同一個行程裡的測試注入時鐘，不加產品的測試開關；驗收報告寫明每一步怎麼跑 | 結束條件、D240、D422、D426、D430、D431 | 全部情境在 CI 通過 | 全部 |
| P1-32 | **第 0 階段的候選缺口**（試作找到的，D243；2026-12-03 完成，#71，計畫當時沒有標，2026-12-17 補記。第 3 點只有瀏覽器測試，repo 沒有元件測試的框架；第 5 點在 P1-16 做完，W-03h1 #143）：見下方的程式工作 | D243、D244、D245、D246、D132、D183、D219、D236、23 §3、§5、29 §8 | 下方每一項的測試都通過；重寫 specdesk 自己的規格之前完成 | 無 |
| P1-33 | **跨模型的 guard 檢查**（2026-12-15 實作完成，#181；D263，架構審查新增；需要 Lifecycle 和決策表兩邊，所以不放在 P1-19 或 P1-20）：在可達、而且條件事件可以發生的快照上評估決策表的 guard，標出在那裡永遠成立或永遠不成立的 guard；條件引用 Lifecycle 的決策表，缺口只回報可達的組合；用 merifold 的公開 API 實作，屬於 specdesk 的整合層；不做 data-aware 的 model checking | D234、D263、11 §7.4、§8 | 在可達快照上永遠不成立、永遠成立的 guard 各出現診斷；只在不可達的組合上有缺口的表不回報缺口；超過檢查預算時回報「檢查沒有完成」（11 §7.2） | P1-19、P1-20 |

**P1-32 的程式工作**：

1. **merge 第 1 步的 fetch 失敗**（D244；分支合併照同樣規則，〔推得：D244〕）：`src/server/projects/merge.ts` 的 `mergeQueued` 在 fetch 失敗時，變更集已經有 `mergePending`（結果不明的紀錄）就回應 `merge.result_unknown`、保留紀錄，否則照現在回應 `merge.fetch_failed`；`src/server/projects/branch-merges.ts` 的同一段，有結果不明的分支合併紀錄時回應 `branch_merge.result_unknown`。回歸測試三個：網路失敗時變更集維持開啟、核准保留、不記成「退回」（D206），回應只帶分類（D205）；先有結果不明的紀錄、再遇到 fetch 失敗，回應結果不明、紀錄保留；non-fast-forward 重試的第二輪 fetch 失敗，結果和第一輪失敗相同。
2. **已放棄、結果不明的變更集**（〔推得：D132、D219〕〔推得：D183、D219〕）：測試目標分支連續幾次 fetch 都停在 base 時紀錄保留、維持已放棄；封存期間不判定，解除封存後的 fetch 照規則判定（含有記下的 commit → 已 merge；離開 base 或被刪除 → 清掉紀錄）。
3. **Workbench 的標示**（D245）：變更集清單的標記（`app/components/change-sets/ChangeSetStateBadges.vue`）和詳細頁的橫幅標出「已放棄，merge 結果不明（之後可能變成已 merge）」，介面字串加進 `app/i18n`；元件測試和瀏覽器測試。
4. **認證失效時的存取調整**（D246）：`src/platform/projects/state.ts` 的 `project.admin`、`project.access_reduce` 已經在認證失效時開放；`tests/project-model.test.ts` 的狀態矩陣註解補上 D246。
5. **讀取交接的專案狀態**（〔推得：D236〕）：P1-16 加上讀取交接的狀態規則（設定中、未初始化關閉）；正式交付在認證失效和封存時的規則第 6 階段再定（29 §8，〔時機已定：D250〕）。
6. 試作另外找到的兩個候選已經考慮過，不列入：簽章驗得過的 merge commit 把草稿、衝突中、沒有核准的變更集標成已 merge，是資料庫比遠端舊時以遠端為準的預期行為（D183、D216）；「專案狀態 × 進行中的 merge」的組合，RFC 的文字已經涵蓋（封存等進行中的 merge 結束、認證失效讓 push 失敗），試作的模型只是少寫了限制。

**現在就能開始**：草案都已確認（D250），每個工作項目只受表格裡的依賴限制。沒有前置依賴的是 P1-01、P1-07、P1-30、P1-32；P1-02 可以先寫對照表；P1-20 的檢查器在 P1-01 有 schema 之後就能開始。

- **關鍵路徑**：P1-01 → P1-03 → P1-04 → P1-13 → P1-14 → P1-16 → P1-31。P1-09、P1-10、P1-12 要在 P1-14 之前完成，可以和 P1-13 並行。
- **Lifecycle 這條線**：P1-17 → P1-18 → P1-21 → P1-22 → P1-25。merifold 0.2.0 已經發布，沒有項目被外部套件擋住。P1-19、P1-20 完成後接 P1-33。
- P1-04 之後，Review（P1-09 至 P1-12）、Impact（P1-13）、資源（P1-07、P1-08）、Lifecycle（P1-17 起）四條線可以並行。
- 每個工作項目可以再拆成多個 PR；PR 說明引用工作項目編號和 D 編號。

## 恢復第 1 階段之前

owner 在 2026-12-07 指派：下面的工作全部完成之後，才繼續第 1 階段剩下的工作項目（見「第 1 階段剩下的項目」）。W-01、W-02 是第一批指派，W-04 是同一天決定的 supply-chain 設定（D316、D319），三項都已完成。W-03 由 owner 在同一天授權：「W-03 整個做完才繼續」。owner 同一天在決定頁面逐題確認了基礎重構和 W-03 的設計（D320–D335），順序是：

1. **基礎重構（F）**：D321–D325 的資源粒度、Rule 和 Clause 合併的對照、Lifecycle 格式、引用和名稱空間、bedrock 的能力歸屬（D320）。
2. **W-03**：結構化內文，包括 P1-16、P1-25、P1-26、P1-29 裡和結構化內文有關的部分（D320）；2026-12-09 起 P1-16、P1-25、P1-26 是整項（D363）。
3. **W-06**：提早寫一小塊 specdesk 自己的規格（D397，owner 2026-12-13 決定補做）。
4. **W-07**：正規化覆蓋率（D398，owner 2026-12-13 決定補做）。
5. **W-05**：guard 抽象（D396，owner 2026-12-13 決定補做）。
6. **W-08**：數值片段和沒有標示的數字（設計 D413，owner 2026-12-15 決定；位置見 W-08 一節）。
7. **S-01**：檢查能力的 spike（D345，owner 2026-12-08 決定）。
8. **第 1 階段剩下的項目**。

F、W-03、W-05、W-06、W-07、W-08 和 S-01 不屬於第 1 階段的工作項目（D306、D345、D396、D397、D398、D413），只是排在第 1 階段恢復之前；它們之間的順序見 D399；W-08 的位置不在 D399 裡，見 W-08 一節。編號照加進計畫的先後，不是執行的順序。照 owner 的單線規則，一次一個 PR。

| 編號 | 工作 | 依據 | 驗收 | 狀態 |
| --- | --- | --- | --- | --- |
| W-01 | **bedrock 合併和訂單付款 spike**：merifold、verdifold 用 `git mv` 合併成 private 套件 `packages/bedrock`；照盤點的對照表改名、建內部的 `src/core`；specdesk 改用 `bedrock/lifecycle`，使用者看到的文字改成 Lifecycle 的說法；新增 `bedrock/expression`（實驗性）；訂單付款 spike 的組合程式和報告 | D304、D306、D307、D309、D310、D311，26 §6、§7、§8、§9，`docs/packages/bedrock-inventory.md` | bedrock 的測試數不少於合併前（655），每個模組的 coverage ≥ 90%，typecheck、lint、build 通過；`dist` 的程式碼去掉名稱差異後和合併前逐字相同；打包後在 workspace 外對每個 subpath 跑使用端檢查（含 Vue 選用 peer、瀏覽器隔離、Node 22）；`git log --follow` 追得到 merifold 和 verdifold 的歷史；specdesk 乾淨 clone 的 `pnpm check` 通過，`smoke:package` 只裝 specdesk 的 tarball；Lifecycle Config 的 schema sha256 不變；`docker build` 和 image smoke 通過；lifecycle 和 decision 各一次完整的 mutation（門檻 90）；spike 能用 node 重跑，報告回答 26 §8.1 的五個衝突問題，結論都是提案 | 完成：#115（從 deviltea-labs 匯入歷史，D304）、#116（`packages/` 的文件和註解翻成台灣繁體中文，D309）、#117（bedrock、`bedrock/expression` 和 spike，D310、D311）；spike 的結論由 owner 確認成 D312–D314 |
| W-02 | **測試執行最佳化** | — | 全套 PR CI 的牆鐘時間 ≤ 6 分鐘，而且一個測試都不少；只改文件的 PR ≤ 2 分鐘；main 永遠跑全套；本機 `pnpm check` 只 build 一次，並有增量的 `pnpm test:changed`；分片的聯集檢查（所有分片合起來剛好是全部測試）；判斷範圍的規則有單元測試，未知的路徑一律全跑 | 完成：#117（只 build 一次、依耗時分片、依變動範圍略過重的 job）、#120（三個大測試檔依主題拆開，測試分片改成 5 片）。owner 接受目前約 6 分鐘的 CI，不再做其他最佳化 |
| W-04 | **supply-chain 設定**：`pnpm-workspace.yaml` 加上 `minimumReleaseAge: 4320`、`trustPolicy: no-downgrade`、`blockExoticSubdeps: true`；另外試 `strictDepBuilds` | D316、D319，26 §10 | 第一個 PR 加前三項設定，`pnpm install --frozen-lockfile` 和 `pnpm check` 通過。第二個 PR 試 `strictDepBuilds`：`sharedWorkspaceLockfile: false` 下不生效，由 D319 改成 `pnpm-workspace.yaml` 的 `ignoredBuiltDependencies` 審查清單加上 CI 檢查（`scripts/check-ignored-builds.mjs`，static job 和 `pnpm check`）；有 script 卻不在清單裡的套件、清單裡多餘的項目都讓檢查失敗，乾淨安裝時檢查通過、三份 lockfile 不變。deviltea-labs 的 `shellEmulator` 和 `nanoid` override 不採用 | 完成：#118（前三項設定）、#119（審查清單和 CI 檢查，D319） |

### F：基礎重構

- **設計（F-00）和小型對照（F-B6）已完成**：[F-00 設計提案](../rfc/research/f00-foundation.md)、[F-B6 的對照](../research/2026-12-08-rule-clause-comparison/README.md)。owner 在 2026-12-08 確認了設計提案 §11 的三題和 digest 的範圍（D336–D339），review 之後另外確認名詞的欄位、名稱空間和 MCP 輸入的規則（D340–D342），其餘標「推得」的修訂寫進各章（F-00r）。
- **驗收條件**從 RFC 和確認後的決定推導（每條標 D 編號或 RFC 段落），不從實作反推。
- 照 owner 的單線規則，一次一個 PR，依下表的順序。規模是含測試的粗估，參考現有程式的大小，沒有實際量測，誤差可能到一倍。

| 編號 | 工作 | 驗收 | 相依 | 規模 | 狀態 |
| --- | --- | --- | --- | --- | --- |
| F-00 | **基礎重構的設計**（設計提案） | owner 確認真正的選擇（D320） | 無 | — | 完成：D336–D342 |
| F-B6 | **Rule 和 Clause 合併的小型對照** | 結果交給 owner 決定（D322） | 無 | — | 完成：D336 |
| F-00r | **確認紀錄**（文件）：D336–D342 記進 decisions.md；推得的修訂寫進 01、02、11、15、16、18、19、20、21、22、24、26、27 章；這張表 | `node docs/rfc/tools/check.mjs` 沒有錯誤；設計提案 §11、§12 的每一項都有對應的決定或 RFC 段落 | F-00 | M（文件） | 完成：#122（D336–D342 記進 decisions.md） |
| F-01 | **每條 Rule 一個檔案，合併成一種節點**：`semantic/rules` 集合、`parent`、`rank`、位置和搬移；Feature 只放自己的欄位；Contract 和 Clause 拿掉，`constrains` 改到 Rule 上；實際上已刪除；Rule 的 `derivedFrom`；Impact、merge 前檢查改成資源粒度；拿掉內嵌節點的程式；`src/server/authoring-http.ts` 的 `locked`、`impact_acknowledgement_required` 殘留用獨立的 commit 刪掉 | (1) 每條 Rule 一個檔案，檔名是 ID，帶 `parent`、`rank`；Feature 檔案沒有 Rule（D321）。(2) 兩個變更集改同一個 Feature 的不同 Rule、或各新增一條，同步不衝突；改同一條衝突（D176、D321）。(3) 同一個位置的並行插入同步後兩條都在，順序依 `rank` 再依 ID，兩邊相同（11 §2〔推得：D321〕）。(4) 只改 `rank`、搬到另一個 Feature，Impact 不列引用方、D152 不重開，變更集仍要核准（D254、D321、D149，21 §5 的推得）。(5) 刪除照 D58；Feature 軟刪除時它的 Rule 算已刪除，引用只警告；`parent` 不存在或不是 Feature 時寫入成功、validate 報 error 擋 merge；在已軟刪除的 Feature 底下建立或復原 Rule，寫入成功、Rule 算已刪除、merge 只警告（D58、D110，11 §2 的推得）。(6) merge 結果裡 Rule 檔不見擋 merge（21 §4、D321）；沒有 `semantic.embedded_node_omitted`、`semantic.ambiguous_node` 這些內嵌節點的診斷，批次寫入沒有 `owner` 參數。(7) 同一批建立 Feature 和它的 Rule；搬移 ID 不變；呼叫端不寫 `rank`（24 §1 的推得）。(8) Rule 可以帶 `derivedFrom`，只改它不算修改（D95、D271）。(9) Rule 的 digest 不含 `notes`、`derivedFrom`、`rank`、`parent`（D281，18 §2.1 的推得）。(10) 沒有 Contract 和 Clause；`constrains` 在 Rule 上，指向 Feature 或 Rule，不能指向自己的 `parent`；`demonstrates` 指向 Rule、Feature；Gherkin 以 Feature 為範圍（D336）。(11) SQLite、PostgreSQL 兩邊 `pnpm check` 通過 | F-00r | L–XL：約 2,500–3,500 行 | 完成：#123 |
| F-02 | **名詞和名稱空間**：`semantic/nouns`、`key`、`title`、`definition`（先只接受文字片段）；名稱索引；拿掉 Rule 的 `definition` 和覆蓋的排除 | (1) 名詞一個檔案，分類 `semantic`；欄位是 `key`、`title`、`definition`（D321、D340）。(2) `key` 是 camelCase，比對不分大小寫；新加的重複寫入時拒絕；兩個變更集各加同名，validate 報 error 擋 merge（D324、D341，比照 D255）。(3) 已刪除的名詞不佔名稱，復原時撞名拒絕；MCP 用名稱解析時只看沒刪除的名詞（D341）。(4) 名詞不在測試依據覆蓋和 UI 需求覆蓋裡；Rule 沒有 `definition` 欄位（D321）。(5) 批次寫入、讀取、大綱、搜尋支援名詞（24 §1 的推得）。(6) 名詞的 `type` 寫了拒絕（留給 W-03d）。(7) 名詞的 digest 只排除 `notes`、`derivedFrom`，改 `key` 會讓交接過期（D340） | F-01 | M：約 1,200–2,000 行 | 完成：#124 |
| F-03 | **片段陣列**：Rule 的 statement、名詞的 `definition`；引用 Rule 和名詞；MCP 的字串解析；顯示字串；大綱和搜尋 | (1) 儲存的是片段陣列，寫入時正規化，沒有任何標記（D324）。(2) 引用目標是 Rule、名詞；種類不對、不存在擋 merge，已刪除只警告（D110，21 §2〔推得：D280、D321、D324〕）。(3) MCP 接受片段陣列和含 `{{ref:}}` 的字串（ID、`tmp:` 代號、名詞 `key`），沒有跳脫；近似但不合法的標記照文字存、回應附提示（D324、D342）。(3a) 名詞的 `definition` 可以引用其他名詞和 Rule（D340）。(4) 讀取回傳片段和顯示字串，顯示照 D258；大綱、搜尋回傳顯示字串，搜尋比對引用目標的顯示文字（D324 修訂 D272）。(5) 像 UUID 的文字帶提示、不擋寫入（D324）。(6) 被引用的 Rule、名詞改了，引用方在 Impact（D147） | F-02 | M：約 800–1,500 行 | 完成：#125 |
| F-04a | **Lifecycle 元素格式、編譯器、匯入器**（specdesk 內部模組，還不切換儲存） | (1) 元素格式的 schema 和同一個資源內的檢查（11 §7.2〔推得：D323〕）。(2) 以 `key` 為名稱編譯，四份 fixture 編譯回原本的 Config，canonical JSON 逐字相同（D323、D310）。(3) 匯入器和編譯器的來回轉換性質測試。(4) 以 ID 衍生的名稱和以 `key` 為名稱編譯，可達狀態數、可用事件表（對回元素之後比較）、案例數、每一條 assertion 的結果、`define()` 診斷、整合層 lint 標出的項目（對回元素之後比較）相同；任意改 `key` 不改變 ID 名稱的任何輸出（D337）。可用事件表和 lint 在 F-00 的實驗裡沒有量，這一條是第一次驗證。比對範圍照 D351：案例數比 compact 之前的數字（effects 和 global），每個效果案例的效果（最後事件、長度、Then）也相同；compact 之後的數字只在四份 fixture 上比對；有行為 error 的模型只比「無效」這個判定。(5) digest：只改 `key` 和說明不變，改旗標、`fold`、結構、ID 會變（D323、D339）。(6) 附 slice A 和試作最大模型兩種名稱的時間比較。(7) 2026-12-08 owner 在 review 補充：`@spec:path:` 的摘要函式照 D348 實作、附固定測試向量（含沒有事件的路徑），不接進儲存；沒被用到的 FSM 事件寫入拒絕（D349）；匯入時共用 FSM 只在部分 member 路徑寫了外殼就拒絕（D350） | F-03（只是順序；程式上不相依，owner 想先處理風險時可以提前到 F-01 之後） | L：約 1,500–2,500 行 | 完成：#126（D348–D351） |
| F-04b | **切換 Lifecycle 的儲存和引用**，拿掉改名機制 | (1) Lifecycle 存元素格式；`necessary` 必填；說明和旗標只在根的公開事件（D323，11 §7.2 的推得）。(2) 錨點、決策表的 Lifecycle 條件、guard、`eventPath`、`fold` 存 ID；MCP 輸入接受 `key`，輸出帶 `{ id, key }`（D323，11 §7.3 的推得）；整份取代時元素依 `id`、沒有 `id` 時依同範圍同 `key` 對應，找不到的 `key` 是新元素（D342）；這份 Lifecycle 找不到的 `id` 是格式正確、沒有其他元素使用的小寫 UUIDv7 時當成這個元素的 ID，衝突時寫回自己的版本、刪掉再帶原 ID 加回，引用都會恢復；別種元素正在用、重複或格式不對的 `id` 拒絕（D352）；MCP 回應裡 Lifecycle 診斷的位置是 key 檢視的名稱位置，validate 和存放的資料維持元素 ID 位置（D353）。(3) 改 `key` 只寫一個檔案；衍生路徑和 `@spec:path:` 不變（D323、D337、D338）；`@spec:path:` 用 F-04a 照 D348 實作的函式。(4) `lifecycle-rename.ts`、MCP 的 `rename_contract_names`、改名紀錄表（新增一個刪表的 migration）、`Specdesk-Lifecycle-Rename` trailer、`bedrock/lifecycle/schema.json` 的釘住測試都刪除（D323 取代 D286、D287、D299）。(5) 結束條件 3 照 D337 的意思比對通過。(6) D274 的拒絕拿掉（D323） | F-04a | XL：約 3,000–4,500 行，另外刪掉約 1,500 行 | 完成：#127（拿掉改名機制）、#128（切換儲存和引用，D352、D353） |
| F-05 | **bedrock 的能力歸屬**：11 §7.4 列的六項搬進 `bedrock/lifecycle`；specdesk 改用它們，刪掉 specdesk 自己的可達圖列舉 | (1) 11 §7.4〔推得：D325〕列的六項在 `bedrock/lifecycle`，共用 bedrock 的預算（D325）。(2) 每個模組 coverage ≥ 90%、lifecycle 的 mutation ≥ 90（D325）。(3) specdesk 的 lint 和檢視輸出（對回元素之後）和改之前相同。(4) bedrock 既有的分析結果不變（D310），既有測試不改內容照樣通過。(5) 搬進去的 API 是參數化的通用說法，公開 API、診斷和文件不提 SpecDesk（D344，11 §7.4 的推得） | F-04b | L：約 1,000–1,800 行，加兩次完整的 mutation | 完成：#129（六項分析搬進 bedrock；lint 加工作量上限、重放改照實際工作量，預算以內輸出不變） |
| F-06 | **Scenario 內部模型的基礎**：三段步驟、步驟片段（文字、名詞引用）、匯出 | (1) Scenario 存 `given`、`when`、`then`，`when`、`then` 至少一步；沒有關鍵字欄位和順序檢查（D331，11 §2 的推得）。(2) 步驟片段是文字和名詞引用；值的佔位片段寫了拒絕（留給 W-03f）。(3) 匯出每段第一步用該段的關鍵字、其餘用 And，能被 `@cucumber/gherkin` 解析，tag 照 D250，語言照 D66。(4) 步驟和 title 匯出後一行（11 §2）。(5) 名詞改了，引用它的 Scenario 在 Impact（D147） | F-03 | M：約 1,000–1,800 行 | 完成：#130（三段步驟、步驟片段、匯出；11 §2 補上四條推得） |

- **總量**：7 個程式 PR 加一個文件 PR，含測試約 11,000–18,000 行；照過去一個 L 的 PR 要兩到七輪 review 的節奏，單線大約 3–5 週。最大的不確定處是 F-04b 的範圍和 F-05 的 mutation 分數。
- **受影響的已 merge 項目**（資訊，不是決定的理由）：P1-01、P1-03、P1-04、P1-05、P1-06、P1-13、P1-14、P1-15、P1-17 到 P1-23 的程式和測試要照上表改寫；模組逐一的處理見設計提案 §9。
- **F 完成的條件**：上表的 PR 都 merge，`pnpm check` 和 `pnpm packages:check` 通過，結束條件 3 的 fixture 轉成新格式後照 D337 的意思比對通過（改名那一點照 D323）。

### W-03：結構化內文

- **設計第三版已確認**（owner，2026-12-09）：[W-03 設計第三版](../rfc/research/w03-design-v3.md)列出 31 處〔待討論〕的解法、九個問題和四個確認項。owner 選了每一題的建議選項，只有 Q6（單位）選了量綱分析；決定記成 D354–D368，推得寫進各章（W-03r）。下表照確認後的拆分和順序（D364），驗收條件從 RFC 和決定推導，每條標 D 編號或 RFC 段落。
- **在 F 之後**（D320）。設計的依據是 [W-03 設計第三版](../rfc/research/w03-design-v3.md) 和 owner 的決定 D321–D368（第二版 [w03-structured-content.md](../rfc/research/w03-structured-content.md) 是更早的研究紀錄，和之後的決定不同的部分照決定改）。具體格式由 W-03 的設計定案，2026-12-09 已經寫進 RFC；量綱分析帶出的 MCP 單位寫法同一天由 D367 定下。
- **W-03a 照 D320 排在 F 之後**。它只改 `bedrock/decision` 的測試，和 F 沒有程式上的相依；單線規則下提早做也不會平行，只是換順序，所以維持在 F 之後。
- W-03 草案裡的詞彙表、裸名稱、`{{ref:<條目 ID>}}`、`name` 欄位，照 D321、D324 和 F-00 設計提案 §3.5 改成名詞檔案、ID 引用、片段陣列和 `key`。
- ~~下表照設計第二版 §8 的拆分，依 D320–D335 調整內容；規模見設計第二版的粗估，沒有實際量測。~~ 2026-12-09 起下表照設計第三版 §11 的拆分（D364）。規模是含測試的粗估，沒有量測；F 的實際規模顯示誤差可能到三倍。
- **D345 併進 W-03 的五項**（owner，2026-12-08）：區間分析、線性算術的判定程序、有長度上限的展開放在 W-03b2；例子列的來源標示放在 W-03f；邊界覆蓋（D328）放在 W-03g1；規格的 mutation 測試在 W-03g2（mutant 的產生在 W-03c2、W-03b3）。
- **公式的 property-based testing 併進 W-03**（D347，owner，2026-12-08）：產生器、自動推出的性質、縮小和關係型性質的求值放在 W-03b3（`bedrock/expression`）；性質和 Rule 的對應、反例轉成建議的例子列放在 W-03g2。
- **範圍**（D363）：W-03h 做完 P1-16、P1-25，W-03i 做完 P1-26；P1-29 只有結構化內文的部分在 W-03j。
- **工程改進**（D345，實作時處理，不另外排工作項目）：增量檢查（只重算改到的元件）和跨變更集快取分析結果，在 W-03d、W-03e、W-03f 的跨資源 validate 和一致性檢查實作時一起考慮；符號表示（BDD）等遇到大模型再研究（[backlog](../rfc/backlog.md) §11）。

| 編號 | 工作 | 驗收 | 相依 | 規模 | 狀態 |
| --- | --- | --- | --- | --- | --- |
| W-03a | **`bedrock/decision` 的 mutation 測試**：只加測試，`dist/decision` 不變 | 完整的 mutation（concurrency 照設定檔）不算 timeout 的分數 ≥ 90%（2026-12-07 是 89.56%），算 timeout 的分數照舊 ≥ 90%（D315，26 §9.3） | F（D320 的順序；程式上沒有相依） | — | 完成：#131（不算 timeout 89.56% → 91.39%，算 timeout 92.33%；dist/decision 不變） |
| W-03r | **確認紀錄**（文件）：D354–D368 記進 decisions.md；設計第三版的推得寫進 11、18、19、21、24、26、27、28 章；這張表 | `node docs/rfc/tools/check.mjs` 沒有錯誤；設計第三版 §1 的 31 處〔待討論〕都有對應的決定或推得段落，不屬於 W-03 的 Operation Contract 照舊標〔待討論〕；Q6 帶出的 MCP 單位寫法由 D367 定下 | owner 確認 | M（文件） | 完成：#132（D354–D368、RFC 修訂、W-03 的拆分和驗收） |
| W-03b1 | **core 的純量型別和 expression 的基礎**：core 的純量型別（包括單位）、格點和區間；decision 原生支援 decimal、money；expression 的單位型別檢查、格式版本、只檢查形狀的入口、由型別產生 JSON Schema、比較的位置和比較兩邊的值；expression 加進 mutation 的 target | (1) 既有 decision 的測試不改內容照樣通過；改前改後的建置對既有 fixture 和測試產生的定義，求值、分析、比較的結果逐項相同（D310）。(2) decision 的輸入、輸出值域接受 decimal 和 money，在格點上推理，solver 不會找到格點之間的值；不同幣別在定義時拒絕；和 BigInt 的整數單位 oracle 比較（D326 第 5 點）。(3) 純量型別只有一套，在內部的 core，不公開 `bedrock/core`（D311、D326）。(4) expression 匯出格式版本和 wire format 文件（D366：bedrock 的格式版本是編譯器的目標）。(5) 只檢查形狀的入口不讀引用和型別。(6) 由型別產生的 JSON Schema 接受合法的值、擋下不合法的值（D313、D317、D333）；帶單位的數值有 `x-bedrock-unit` 標註，值是正規的單位字串（D359、D367）。(7) 列出比較的位置，求值回傳每個比較兩邊的值（11 §6 的邊界覆蓋，D328）。(8) enum 值接受任意不空的一行字串，list 的欄位以 `key` 識別（D358）。(9) 單位（D359，11 §2）：`integer`、`decimal`、`money` 帶單位的指數；加減、比較、`min`、`max`、`if` 的兩支、`in` 的選項不同單位是 `UNIT_MISMATCH`；乘除把指數相加減，抵銷後是無量綱；帶單位的字面值；沒有隱含的換算（`kg + g` 拒絕，`÷ 1000 g/kg` 得到 kg）；幣別的規則照舊；同一份定義去掉單位後求值的結果逐項相同；單位代數有性質測試（交換、結合、相消）；單位的正規化和格式化：正規形式依碼位排序、負指數放到 `/` 後面、無量綱不寫 `unit`，物件和字串互轉後相同，字串只有單位、不含幣別（D367，11 §2）。(10) expression 加進 mutation 的 target，不算 timeout ≥ 90%，每個模組 coverage ≥ 90%（D325）；之後每個 W-03b PR 都維持。(11) 公開 API 和文件不提 SpecDesk（D344） | W-03r | 2,800–5,000 | 完成：#133（core 純量型別和單位、decision 原生 decimal 和 money、expression 基礎；D369、D370；mutation 不算 timeout decision 91.23%、expression 94.45%） |
| W-03c1 | **decision 的決策表格式和 match**：決策表格式、define、match、三種 hit policy；暴力 oracle | (1) 決策表格式：輸入和輸出是 core 的純量型別、三種 hit policy、規則、不可能的組合不帶理由；格式版本和文件（D326、D344 第 4 點）。(2) 有缺口、矛盾的表照樣 define 得過（D241）。(3) match 回傳命中的規則、狀態（決定、缺口、矛盾）和輸出；三種 hit policy 的語意照 11 §8〔推得：D235〕（D326 第 3 點）。(4) 小的有限值域上和暴力 oracle 比較 match 的全部結果。(5) 既有的 First Match 圖不變（D305、D310）。(6) decision 的 mutation 含新程式不算 timeout ≥ 90%（D315）。(7) 公開 API 和文件不提 SpecDesk（D344） | W-03b1 | 2,000–3,000 | 完成：#134（決策表格式、define、match、三種 hit policy、暴力 oracle；D371；mutation 不算 timeout decision 92.25%） |
| W-03c2 | **方塊代數的分析**：分析、輸出值的區域、排除區域、預算和 solver 後援、行為比較、決策表的 mutant、benchmark | (1) 分析回傳缺口、重疊、矛盾、到不了和不會生效的規則、每條規則和每個輸出值的區域，結果是區域、完整列出（D326 第 2 點）。(2) 格點上精確：scale 0 的 `lt 1000` 和 `gte 1000` 沒有缺口，scale 2 的 `lte 999` 和 `gte 1000` 有缺口。(3) 接受額外排除的區域（給 P1-33）。(4) 方塊數超過預算時改用 solver 判斷有沒有缺口和矛盾並給見證；solver 也超過時回報不完整，已得到的區域照列（11 §8〔推得：D312、D326〕）。(5) 交叉驗證：小值域對暴力 oracle 全部結果相同；隨機表的性質測試（缺口和各規則決定的區域互斥、聯集等於可能的值域）；轉成 First Match 圖，既有 solver 判斷缺口和矛盾的存在一致。(6) 行為比較回傳輸出改變、新增或失去覆蓋的區域。(7) 決策表的 mutant：區間端點 ±格點、開閉互換（11 §6〔推得：D345〕，D364）。(8) benchmark：結束條件 3 的兩張表和合成的大表，記下方塊數和時間。(9) mutation 同 W-03c1 | W-03c1 | 2,500–4,000 | 完成：#135（決策表的方塊代數分析、預算和 solver 後援、行為比較、mutant、benchmark；D372、D373；mutation 不算 timeout decision 92.99%） |
| W-03d | **specdesk 的公式、Predicate 和名詞的型別**：名詞的 `type`（欄位、enum 值、單位）、Rule 的 `expression`、名稱空間、編譯器、validate、遞移的 Impact（公式和 Predicate 的部分）、查名稱、試算（公式和 Predicate）、範例資料的 `noun` | (1) 名詞的 `type` 照 11 §2「`type` 的寫法」在寫入時檢查形狀，`semantic.noun_type_not_supported` 拿掉；欄位和 enum 值是帶 ID 的元素，MCP 的 key 檢視和整份取代照 11 §2（D358、D342）；單位存成指數物件，boolean、enum 寫了 `unit` 拒絕，MCP 接受物件和字串（`1/kg`、`kg*m/s^2`），輸出正規字串，文法不對或名稱不合法時寫入拒絕（D359、D367）。(2) Rule 的 `expression` 照 11 §2，引用存 ID，MCP 用名稱（D324、D343）。(3) 公式和 Predicate 的 `key` 進名稱空間，D341 的撞名、復原規則；Feature 的復原和 Rule 從已刪除的 Feature 搬出來兩條寫入路徑都經過撞名檢查；寫入檢查、validate 和名稱解析用同一個「實際上已刪除」（Rule 跟著所屬的 Feature，PR #124 review）。(4) 11 §2 的寫入時拒絕，包括閉包都在同一條 Rule 裡時的型別、幣別、單位、scale 和循環錯誤。(5) validate：引用不存在擋 merge、已刪除只警告（D110）；跨資源組合的錯誤（包括 `UNIT_MISMATCH`）擋 merge（21 §4、D359）；同一個元素 ID 在兩個檔案擋 merge（11 §2）。(6) 編譯器在 specdesk，名稱用 ID 衍生的名稱，診斷對回 ID；任意改 `key` 不改變任何分析結果（D337、D343，11 §8）。(7) 遞移的 Impact（公式和 Predicate）：值的語意改變（包括單位）遞移，只改說明只算直接引用（D330、D147，21 §5）。(8) 查名稱、試算（公式和 Predicate，D328 第 3 點）、讀取附上依賴和由結構產生的文字（D306），單位照 11 §2 的正規字串輸出，不含幣別（D367）。(9) 範例資料的 `noun`：值不符合擋 merge；名詞改型別時以它當型別的範例資料受影響（19 §4，D333、D147、D364）。規模從第二版的 L 增加，理由見設計第三版 §11.2 | W-03b1 | 3,500–5,500 | 完成：#136（名詞的型別和單位、Rule 的 expression、名稱空間、編譯器、validate、遞移的 Impact、查名稱和試算、範例資料的 noun；D374–D376） |
| W-03e | **specdesk 的決策表改用 bedrock**：SpecDesk 的決策表格式和編譯器；取代 P1-20 的格式和檢查器；試算和遞移的 Impact 加上決策表 | (1) SpecDesk 的決策表格式照 11 §8「SpecDesk 的決策表格式」，取代 P1-20 的格式；那一節的寫入時拒絕和 validate 清單（D343、D358）。(2) 編譯器在 specdesk，編譯成完全具體的 bedrock 決策表，名稱用 ID 衍生的名稱，改 `key` 不改變結果（D343、D337）。(3) 檢查改用 bedrock，`decision-table-check.ts` 的笛卡兒積檢查和組合數上限刪除（D326）。(4) 結束條件 3 的兩張表照 D365 改寫後，缺口、矛盾、到不了的規則、guard 的結果和改寫前一致。(5) guard：每個條件事件至少一個區域產生、一個區域不產生（D235、D232）。(6) 決策表的 `key` 進名稱空間（D324 第 4 點）。(7) 覆蓋的「通過檢查器」改用 bedrock 的結果，條件照 11 §6（D264）。(8) Impact 附上行為差異，不縮小範圍；試算和遞移的 Impact 加上決策表（21 §5〔推得：D243、D326〕，D364）。(9) 數值欄的來源帶單位時，儲存格照來源的單位，不另外寫（D359） | W-03c2、W-03d | 2,500–3,500 | 完成：#137（決策表改用 bedrock 的格式、編譯器、檢查、guard、名稱空間、覆蓋、Impact 的行為差異、試算；結束條件 3 兩張表和 P1-20 baseline 一致；整張表的大小上限；D377、D378） |
| W-03f | **例子表**：例子表和列、值的佔位、一致性檢查、Gherkin；遞移的 Impact 加上例子列 | (1) 例子表照 11 §2「例子表」；呼叫端可以帶回列的 ID、整份取代依 `title` 對應、拿掉就是刪除、`source` 必填（D356）。(2) 那一節的寫入時拒絕；值的佔位照 11 §2，`semantic.step_value_not_supported` 拿掉。(3) validate：欄的來源、值的型別和範圍、範例資料的引用（D318、D314、D333、D110）。(4) 一致性檢查的診斷和歸屬照 11 §7.4（D312 第 5 點、D314）；求值的步驟（綁定、編譯、求值、重放、比對）是實作，起點是設計第三版 §3.1。(5) Lifecycle 上的位置照 11 §2「例子表」：Scenario 的 `eventPath` 加上狀態欄，同一份 Lifecycle 在一個 Scenario 裡只能用其中一種（D354）；路徑上有 guard 的條件事件用那一刻的快照和這一列的值求決策，決策產生的條件事件和路徑不同是已知矛盾（11 §7.4 的推得）。(6) 矛盾附上 `source` 的提示（D345 第 5 點、D356）。(7) Gherkin：每一列一個 Scenario，`@spec:id:<列 ID>`、`@spec:examples:<Scenario ID>`、`@spec:demonstrates:`，佔位換成值，能被 `@cucumber/gherkin` 解析（D321、D250）。(8) Impact、D149、D152 以列為單位，Scenario 的 digest 不含 `examples.rows`；Review 可以錨定在列上，錨定的列刪除後照 27 §4 第 7 點歸檔；P1-14 的影響確認串能列「Scenario 加列」；遞移的 Impact 加上例子列（D357、D356、D330）。(9) 結束條件 3 的 fixture 照舊通過 | W-03e | 3,000–4,500 | 完成：#138（例子表的格式和列的身分、值的佔位、validate、一致性檢查、Lifecycle 上的位置、Gherkin、以列為單位的 Impact 和 Review 錨點、試算和讀取附列的求值結果；D379–D382） |
| W-03g1 | **invariant 錨點、邊界覆蓋和證據的基礎** | (1) invariant 錨點的 `predicate` 照 11 §7.3：只有 invariant 能寫，不存在或種類不對擋 merge（D312 第 4 點、D110）。(2) 「例子表都成立」照 D355：列經過的每個快照都算；依位置進來、求不出 Predicate 的列排除並列成資訊，依 `demonstrates` 進來的算未完成；只看 Predicate 和它的依賴上的已知矛盾；D279 的第 1、3 個條件照舊（D312 第 4 點）；列落在錨定處、Predicate 不成立是已知矛盾（D327）。(3) 邊界覆蓋照 11 §6，只列成資訊（D328；邊界的定義是實作細節，起點是設計第三版 §3.5）。(4) 證據帶 kind、level、claim、assumptions，這個 PR 先有結構和例子兩層（D265、D312）；invariant 錨點連到 Predicate 時層級是例子一致，錨點的 `assume` 和抽樣在 W-03g2（D368）。(6) 範圍是空的（依位置進來的列都被排除，又沒有依 `demonstrates` 進來的列）時依據不成立、算未完成（11 §6 的推得，D327）。(5) 檢查標示新增例子表一致的來源（11 §6） | W-03f | 2,000–3,000 | 完成：#139（invariant 錨點的 Predicate、例子表都成立、邊界覆蓋只列成資訊、證據的 kind 和層級、例子表一致的檢查標示、範圍是空時算未完成；決策表的層級照 18 §2.1 是證明；D383–D386） |
| W-03h1 | **交接的核心**：P1-16 整項，不含 Decision 的種類和豁免 | (1) P1-16 原本的驗收，豁免的部分在 W-03h2（D363）；展開規則第 1 步照 D336，`constrains` 加進來的 Rule 照範圍內的 Rule 展開，所屬的 Feature 只列參照（18 §2）。(2) 展開的節點清單不同也標成過期（18 §2.1〔推得：D281、D254、D321〕）。(3) 例子列每一列一筆 digest，只有改到的列讓交接過期（D357）。(4) 讀取交接的專案狀態規則（29 §8、P1-32 第 5 點） | W-03g1 | 2,500–3,500 | 完成：#143（Implementation Context 的展開、`pinned` 和過期判斷、`readiness` 和 `unresolved`、`decisions[]`、HTTP 和 MCP 的 `get_implementation_context`；tag 當來源延到第 6 階段；D387–D393）；#146（已經 merge 的變更集要來源包含那次 merge 才算；D394） |
| W-03b2 | **證明層**：區間分析、線性整數算術、有上限的展開 | (1) 區間分析 sound：隨機定義上抽樣的值都落在算出的區間裡。(2) 線性整數算術：片段內判斷全稱性質成立或給反例；反例是格點上的合法輸入；小值域上和暴力列舉比較，在預算內結果相同（D345 第 2 點）。(3) list 有 `maxItems` 時展開；非線性和沒有上限的 list 回報沒有完成並寫原因（D345 第 3 點）。(4) `proveExpression` 回傳證明、反例或沒有完成（原因、方法）；公開的 API 在 `bedrock/expression`，共用的工具在內部的 core（26 §8.1〔推得：D311、D345〕）。(5) mutation 和 coverage 同 W-03b1；不提 SpecDesk | W-03b1 | 2,000–3,500 | 完成：#147（`proveExpression`：區間分析、線性整數算術、有 `maxItems` 的 list 展開；非線性和沒有上限的 list 回報沒有完成；`analyzeExpressionRanges`；「求值不出錯」的證明不算位數上限，D395） |
| W-03b3 | **PBT 和 expression 轉正**：產生器、自動性質、縮小、撰寫的性質、expression 的 mutant | (1) 產生器依型別、範圍、精度、幣別產生合法輸入，偏向端點和門檻兩側；同一個 seed 同樣的結果（D347 第 1 點 (a)、D328）。(2) 自動性質照 11 §6 的四種（D347 第 1 點 (b)）。(3) 反例縮到局部最小，結果是決定性的（D347 第 1 點 (c)）。(4) 撰寫的性質照 D361：`assume`、`followUp`（包括 list 的 `map`）、`holds` 和 `run`；第二組輸入超出範圍時捨棄那個樣本並計數，全部捨棄時回報沒有完成。(5) 證得出的升級成證明（D347 第 4 點）。(6) expression 的 mutant：常數 ±格點、比較子互換；區間分析排除等價的 mutant（D345 第 4 點）。(7) expression 轉正：拿掉「實驗性」字樣，wire format 文件定稿（D325）。(8) mutation、coverage 同 W-03b1 | W-03b2 | 2,000–3,000 | 完成：#151（`sampleExpression`、`checkExpression`：先證明、證不出才抽樣，反例縮到局部最小；性質放進格式版本 2，`evaluateExpressionProperty`、`property` 和 `vacuous` 主張；`analyzeExpressionBranches`、`analyzeExpressionMonotonicity`；`generateExpressionMutants`、`assessExpressionMutants`；expression 轉正。實際 +5,346 行，其中測試約 3,000 行） |
| W-03g2 | **specdesk 的 PBT、性質和規格 mutation** | (1) PBT 放進 validate，seed 是編譯後定義的 digest，改 `key` 不改變結果（D328、D337）。(2) 反例的歸類照 11 §6、§7.4；宣告的主張證不出、抽樣也沒有反例時只標證據層級，不產生診斷；證明走不到的 if 分支和永遠不成立的 `assume` 是未完成（D360）。(3) 撰寫的性質存在 `expression.properties`（D361），反例是已知矛盾。(4) 建議的例子列：來自反例、沒涵蓋的邊界、存活的 mutant；預期留空；不儲存（D347 第 3 點）。(5) 規格 mutation 存活列成資訊，附建議的例子列（D360）。(6) 證據層級加上抽樣和證明（D347 第 4 點）。(7) invariant 錨點的 `assume`（D368，11 §6）：只在滿足 `assume` 的樣本上抽樣，沒有反例時層級是抽樣通過；反例是已知矛盾；不滿足的樣本捨棄並計數，全部捨棄時維持例子一致並列一筆資訊；沒有 `assume` 的錨點不抽樣；seed 照 (1)；非 invariant 或沒有 `predicate` 的錨點寫了 `assume` 時寫入拒絕 | W-03g1、W-03b3、W-03c2 | 2,500–3,500 | 完成：#155（validate 裡的證明和抽樣、撰寫的性質、錨點的 `assume`、讀取時的證據層級標示、建議的例子列、規格 mutation `ruleSpecMutation`、性質和 `assume` 的 Impact；bedrock 多了 `findExpressionBoundaryInputs` 和 mutant 的 `within`。覆蓋、建議列和規格 mutation 的 MCP、HTTP 出口在 W-03i1、W-03i2。實際 +4,607 行，其中測試約一半） |
| W-03h2 | **Decision 的種類和豁免**：`waive`、`accept_as_evidence` 和多節點豁免 | (1) Decision 的種類（D278）和綁定照 11 §7.4：多節點時任何一個 digest 改變、或 `finding` 不再出現，豁免失效（D329）；例子列寫 `row`（D357）；單一節點沒寫 `finding` 時照 11 §6 涵蓋那個 digest 下的全部已知矛盾。(2) 豁免的 Decision 歸檔進 Git，格式通過歸檔的 schema 驗證（27 §4）。(3) 已知矛盾列進 `readiness.blocking`，有效的豁免除外（D265） | W-03h1、W-03g2 | 1,500–2,500 | 完成：#158（resolve 時記錄 `waive`、`accept_as_evidence`，綁定由系統算；歸檔格式和讀回時的驗證；有效的豁免涵蓋的已知矛盾從 `blocking` 改列 `advisory`；接受的依據和 Lifecycle 的豁免接到覆蓋率；「牽涉的節點」照 D410；留言串的 Workbench 畫面還沒有，目前只能從 HTTP API 記錄） |
| W-03h3 | **交接的 Lifecycle 內容和結構化內文**：P1-25 整項 | (1) P1-25 原本的驗收全部（D363）。(2) 結構化內文照 18 §2.1「結構化內文的交接內容」：名詞和定義沿依賴遞移展開，digest 都列進 `pinned`，依賴鏈上的定義改了交接就過期（D362）；例子列每一列的結果和 digest（D357）；決策表的區域；證據和假設說明（D261、D265、D312）。(3) 例子表的狀態欄引用的 Lifecycle 加進 `lifecycles[]`（18 §2.1〔推得：D250、D354〕） | W-03h2 | 2,500–3,500 | 完成：#161（整份帶進用到的 Lifecycle，`lifecycles[]` 帶錨點、assertion、診斷和假設說明；名詞和定義沿依賴遞移展開，全部列進 `pinned`，依賴鏈上的定義改了交接就過期；必要 assertion 的 FAIL 列 `blocking`，探索性的列 `advisory`；Lifecycle、名詞、定義的內容可以用 `uri` 讀；兩份 Lifecycle 的假設說明等 P1-33；判讀見 18 §2.1） |
| W-03i1 | **Workbench 的語意規格畫面**：P1-26 的大綱樹、節點檢視、追溯矩陣、局部關聯圖 | P1-26 的大綱樹、追溯矩陣（依據的種類和證據層級分開顯示，沒有籠統的「經過檢查」字樣，D264、D265、D312）、局部關聯圖；名詞出現在大綱；P1-26 原本的瀏覽器測試（D363） | W-03h3 | 3,000–4,000 | 完成：#164（專案多一個 Spec 分頁：大綱樹、節點檢視、追溯矩陣、局部關聯圖，唯讀；看長期分支或預覽開啟中的變更集，畫面寫出讀的 commit；四個讀取在 `/api/projects/:slug/semantic*`；Lifecycle 圖、決策表的區域和檢查結果、建議列在 W-03i2；判讀見 handoff.md §1.2） |
| W-03i2 | **Workbench 的結構化內文畫面** | P1-26 的 Lifecycle 狀態圖、折疊圖、可用事件表；決策表和區域；名詞（型別、單位、JSON Schema、被誰引用）；公式（由結構產生的文字和 statement 並排、依賴、在例子上的值，D306）；例子表（每一格一致或矛盾、算出的值、位置、邊界、建議的例子列）；瀏覽器測試 | W-03i1 | 3,000–4,000 | 完成：#166（節點檢視多了結構化的內文：Lifecycle 的檢查結果、狀態圖、折疊圖、可用事件表；決策表的缺口、矛盾和區域；名詞的型別和被誰引用；公式的 statement 和結構文字並排、依賴、驗到哪一級；Rule 在例子上的值、邊界、建議的例子列、spec mutation；例子表每一格的結果和位置；多一個讀取 `/semantic/rules/:nodeId/examples`；判讀見 handoff.md §1.2） |
| W-03j | **skill**：P1-29 裡語意規格撰寫方法和審查準則中結構化內文的部分 | 撰寫方法和審查準則裡結構化內文的部分（D266）；寫明預期值從需求寫、`source` 的意思、粒度、名稱的命名紀律、單位的寫法和換算（D359）、什麼時候用決策表或公式、性質的寫法（D328、D345、D347、D361）；skill 提到的工具名稱都存在（測試檢查） | W-03i2 | 800–1,500 | 完成：#168（`skills/specdesk-semantic-spec`：入口和 D266 的兩份文件，撰寫方法和審查準則中結構化內文的部分；測試檢查 skill 提到的工具名稱和診斷代碼都存在；沒有新的 D 編號） |

- **總量**：16 個程式 PR 加一個文件 PR，含測試約 38,100–57,500 行；照 owner 的單線規則，依上表的順序一次一個 PR（D364）。D359 的量綱分析讓 W-03b1、W-03d 比設計第三版的原始估計各多約 800–1,500 行和 500–1,000 行（設計第三版 §11.2）。
- **這一輪不處理的缺口**：時間和次數的結構化表示、可量測的非功能需求格式、測試實際執行的結果接回規格、Operation Contract、跨 Rule 的決策組合，列在 [backlog](../rfc/backlog.md) §11，維持現狀（時間和次數照 D243 用具名事件；非功能需求照 D264、D267 用「其他、人接受」）。D313 延後的實體、關係和 aggregate 邊界也在同一節。其中次數（有上限的計數器）和 D313 延後的 `ref`、`forall` 由 W-03 之後的 S-01 研究（D345）。2026-12-15 owner 決定 S-01 的結論：上限是固定小數字的次數可以寫成計數器 member（D416、D417），專用語法等 dogfood（D419），D313 不變、單一 list 的量詞寫法進 skill（D420）。
- **W-03 完成的條件**：上表的 PR 都 merge，`pnpm check` 和 `pnpm packages:check` 通過，結束條件 3 的 fixture 照舊通過。

### W-06：提早寫一小塊 specdesk 自己的規格

- owner 在 2026-12-13 決定補做（D397）：W-03j 做完之後，先用 specdesk 重寫一小塊 specdesk 自己的規格，排在 W-05 的設計之前，讓 W-05 的設計（例如 guard 的組合太多時怎麼辦）有真的規格可以看。
- **範圍只有這一小塊**：整份規格重寫的時機（D162，26 §3）、對照試驗（D268）和 dogfood 的統計（D270、D283）照舊。
- **設計已確認**（owner 2026-12-14，D400、D401）：寫「變更集從草稿到 merge」這一塊；放在專用的規格 repo `DevilTea/specdesk-spec`（D70）；寫完留下來當整份重寫的起點，並註明之後可以重寫；不算 D270 的統計期間，寫的過程卡在哪裡記在這一項自己的紀錄。用接手開發的雲端環境裡暫時的 specdesk 實例寫，寫完 push；長期的實例在整份重寫之前再架，兩台不同時綁同一個 repo。
- ~~**還沒有確認的事**~~（2026-12-14 確認，見 handoff §1.2.1）：W-03j 做完時，用 MCP 的寫入工具在本機的 specdesk 上寫得出這一小塊（第 1 階段剩下的 P1-02、P1-24、P1-27、P1-28、P1-29 的其餘部分、P1-31、P1-33 還沒做）。這是推測，沒有試過；開工時先確認，缺的部分回報 owner。 雲端環境跑不跑得起平台、能不能 push 到 `specdesk-spec` 同樣還沒有試過（D401），開工時一起確認。

| 編號 | 工作 | 依據 | 相依 | 產出 | 狀態 |
| --- | --- | --- | --- | --- | --- |
| W-06 | **提早寫一小塊 specdesk 自己的規格**：用 specdesk 自己的寫入工具，把 specdesk 規格的一小塊重寫成語意規格，帶結構化內文 | D397、D400、D401、D162、D70、D137 | W-03 | (1) 設計和 owner 確認的決定；(2) 寫好的那一小塊規格，加上一份紀錄：寫的過程卡在哪裡、檢查抓到什麼、哪些 Rule 寫不成結構化內文、Lifecycle 連到幾張帶 guard 的決策表（給 W-05 和 W-07 的設計用）。設計已確認（D400、D401）。驗收（2026-12-14 確認寫入工具和雲端環境之後寫進來，見 handoff §1.2.1）：雲端環境的暫時實例 G0 綁 `specdesk-spec`；這一塊（Feature、名詞、Lifecycle、帶 guard 的決策表、Scenario 和例子表）全部用 MCP 的寫入工具寫，經過變更集的核准和 merge push 到 `specdesk-spec`；merge 時 `validate_change_set` 沒有 error，剩下的診斷在紀錄裡逐筆說明；`specdesk-spec` 的 README 註明之後可以重寫（D400 第 3 點）；紀錄放在 `docs/plan/w06-record.md`，經 PR 進 main | 完成（2026-12-14）：`specdesk-spec` main `9f6aec4`，紀錄在 [w06-record.md](w06-record.md)。G0 綁的是 `specdesk-spec` 的本機副本，merge 完用 git push 到 GitHub（proxy 擋 `refs/specdesk/*`；照 D401 回報 owner 之後 owner 選定的做法，紀錄 §2） |

### W-07：正規化覆蓋率

- owner 在 2026-12-13 決定補做（D398）：統計有多少 Rule 帶結構化內文；statement 裡有數字或門檻、卻沒有結構化內文的 Rule 給提示。
- **位置**：排在 W-06 之後、W-05 之前（owner 2026-12-13 確認，D399）：W-06 寫出來的那一小塊是它第一份真的資料，「有數字或門檻」的判斷可以拿它來試。
- **設計已確認**（owner 2026-12-14，D402）：算結構化內文的是決策表、公式、Predicate 和 Lifecycle 的錨點，例子表不算；分母是全部的 Rule 扣掉標了「不需要正規化」的（Rule 上新加的標示，比照 `uiNotNeeded`）；「有數字或門檻」第一版只認阿拉伯數字（全形、百分比也算），中文數字等 W-06 的資料出來再調；提示只列成資訊；Workbench 顯示比例和每一筆提示，`readiness` 列在資訊，交接文件只放一行比例。
- 和測試依據覆蓋（D264，11 §6）是兩件事，不改 D264 的算法。

| 編號 | 工作 | 依據 | 相依 | 產出 | 狀態 |
| --- | --- | --- | --- | --- | --- |
| W-07 | **正規化覆蓋率**：統計帶結構化內文的 Rule 的比例；statement 裡有數字或門檻、卻沒有結構化內文的 Rule 給提示 | D398、D402、D264、D265、D267 | W-03；W-06（第一份真的資料） | (1) 設計已確認（D402）；(2) 實作：(a) 比例是帶決策表、公式、Predicate 或 Lifecycle 錨點的 Rule 數，除以全部的 Rule 扣掉標了「不需要正規化」的；(b) Rule 上有「不需要正規化」的標示，標了不進分母、也不提示；(c) statement 有阿拉伯數字（全形、百分比也算）、卻沒有決策表、公式或 Predicate 的 Rule 有一筆資訊提示，只有錨點的 Rule 也提示；(d) 提示不擋 merge、不擋交付；(e) Workbench 顯示比例和每一筆提示，`readiness` 列在資訊，交接文件有一行比例 | 完成（2026-12-14，#171）：`normalization.ts`，Rule 的欄位 `normalizationNotNeeded`，提示的 `code` 是 `rule.normalization_hint`；實作時的判讀列在 PR 的說明和 handoff §3 |

### W-05：guard 抽象

- owner 在 2026-12-13 決定補做，不等 S-01 的報告（D396）。原本是 S-01 第 (1) 項的一部分。
- **位置**：排在 W-03 全部完成、W-06 和 W-07 之後，S-01 之前，不動 D364 的順序，不提前到 W-03h3、W-03i 之前（owner 2026-12-13 確認，D399）。
- **設計已確認**（owner 2026-12-14，D405）：只在原本的分析下被推翻、加上 guard 之後反例走不到的 assertion 改列資訊並寫明假設；加上 guard 之後才被推翻的 assertion 算已知矛盾、附反例的值，走不到的狀態算未完成，衍生路徑保留、標成走不到；D263 的固定假設說明不動（2026-12-15 由 D418 修訂，固定說明改寫），guard 抽象的結果另外附一句假設；guard 的組合設上限，超過時是檢查沒有完成；D263「不做 data-aware 的 model checking」改寫成「Lifecycle 的模型不含資料，guard 抽象是模型外的一層」。**還沒有定的**：上限的數值，等量過再由 owner 確認。
- **做法的起點**（2026-12-13 對話裡的提案，沒有試作過，不是定案）：`bedrock/lifecycle` 的可用事件表已經回傳整張可達圖；specdesk 用 `bedrock/decision` 算出各個 guard「成立、不成立」有哪些組合同時可能，對每個組合把 guard 不成立的邊拿掉、重算可達，沿用「值在整條路徑上不變」的假設（D355）。bedrock 最多加兩個通用查詢（幾張表的輸出區域哪些組合同時可能；可達分析接受「這條邊允不允許」的過濾），都不提 SpecDesk（D344）。guard 的組合數會不會太多還沒有量過。

| 編號 | 工作 | 依據 | 相依 | 產出 | 狀態 |
| --- | --- | --- | --- | --- | --- |
| W-05 | **guard 抽象**：把決策表的 guard 和 Lifecycle 的可達分析接起來，找出互斥的 guard 造成的走不到的路徑，以及 guard 同時成立時才出現的 assertion 反例。做在 specdesk 的整合層；Lifecycle 的撰寫格式和 `bedrock/lifecycle` 的模型不改，資料不進模型 | D396、D405、D263、D345 | W-03；W-06（設計時參考） | (1) 設計已確認（D405），上限的數值量過之後 owner 確認為 4096（D414，#176）；(2) 實作，驗收（2026-12-15 開工時寫進來）：(a) `bedrock/lifecycle` 的 assertion 檢查接受「這條邊允不允許」的過濾（通用的查詢，不提 SpecDesk，D344），有測試；(b) 原本 FAIL、guard 之下反例走不到的 assertion 改列資訊並附假設；(c) guard 之下仍然或才被推翻的 assertion：必要的是已知矛盾、附反例的值；(d) 原本走得到、guard 之下走不到的狀態是未完成，衍生路徑保留、標成走不到（交接和 MCP 的衍生 Scenario）；(e) D263 的固定假設不動，交接的 Lifecycle 在 guard 抽象做完時多一句假設；(f) 組合超過上限、表不能分析或用完工作量時是檢查沒有完成，寫出查了幾組、共幾組，原本的結果照舊；(g) 沒有 guard 的 Lifecycle 結果不變；(h) 用 D405 的訂單例子測三種情況（門檻 30,000 改列資訊、5,000 已知矛盾、反過來的門檻才被推翻）和上限 | 完成（2026-12-15，#173）：~~上限暫定 256~~ ~~上限 4096（owner 2026-12-15 確認，D414）~~ 上限改成可調（owner 2026-12-15 確認，D415）：組合預設 1,048,576、工作量預設 50,000,000，`specdesk-spec` 量到 128 組；判讀見 11 §7.4 |

### W-08：數值片段和沒有標示的數字

- owner 在 2026-12-15 決定 W-07 的三點判讀（D412、D413）：statement 的數值改由作者標示。Rule 的 statement 多數值片段和純文字片段；正規化的提示只看數值片段，出現在 invariant 錨點連到的 Predicate 裡的數值不提示；文字裡沒有標示的數字另外列出。「不需要正規化」照舊算在 digest 裡，skill 加一句寫 Rule 時就標（這一句和記錄決定的 PR 一起改了，不等 W-08）。
- **位置**：排在 W-05 之後、S-01 之前（2026-12-15 排入）。W-08 修的是 W-07 已知的誤報（w06-record §7），範圍小；owner 要調整順序再改。
- ~~實作之前照 D402 的現狀：文字裡的數字照舊提示。~~ 2026-12-15 實作完成（#175）。推得的細節在 21 §2「數值片段和純文字片段」「數值和純文字的標記」和 11 §6「正規化覆蓋率」。
- 名稱不用 `value`：Scenario 步驟的值的佔位已經用了 `{ value }` 和 `{{value:…}}`，所以數值片段是 `{ number }`、`{{number:…}}`，純文字片段是 `{ plain }`、`{{plain:…}}`（21 §2〔推得〕）。

| 編號 | 工作 | 依據 | 相依 | 產出 | 狀態 |
| --- | --- | --- | --- | --- | --- |
| W-08 | **數值片段和沒有標示的數字**：Rule 的 statement 加上數值片段和純文字片段；正規化的提示改成只看數值片段；列出沒有標示的數字 | D413、D412、D402、D324、D342 | W-07；W-05（單線規則） | (1) 設計已確認（D412、D413）；(2) 實作，驗收：(a) 片段的形狀和寫入時的檢查照 21 §2「數值片段和純文字片段」：只有 Rule 的 statement 接受，原文去掉空白後不空、沒有換行，名詞的 `definition`、Scenario 的步驟、決策表的 `why` 寫了是寫入拒絕，不和相鄰片段合併；(b) MCP 的 `{{number:…}}`、`{{plain:…}}` 和近似的寫法照 21 §2「數值和純文字的標記」，statement 裡的 `{{value:…}}` 和不能有這兩種片段的位置（名詞的 `definition`、Scenario 的步驟、決策表的 `why`）裡的合法標記照文字存並附提示；MCP 工具和 HTTP 的說明跟著改；(c) 顯示字串、被引用時的第一行（D258）、大綱、搜尋、交接的 `statementText` 都照原文，標示前後顯示字串相同，讀到的片段陣列原樣寫回不變；只認 `text`、`ref` 的函式（`fragmentsPlainText`、`displayFragments`、`ruleLabel`、`normalizeFragments`）一併處理；(d) 提示照 11 §6「提示的條件」：只看數值片段，只有錨點的 Rule 照樣提示，連到的 Predicate（遞移的公式和 Predicate、`assume`）裡出現的數值不提示；比對照「出現在裡面」，全形、千分位、百分比、money、帶單位的字面值、取不出數字的原文、已軟刪除的 Predicate 各有測試；提示列出沒被檢查到的數值片段；(e) 沒有標示的數字照 11 §6：validate 的資訊，每個文字片段一筆、每段連續的數字一項，標了「不需要正規化」的 Rule 和像內部 ID 的字串裡的數字不列，寫入回應帶，Workbench 的 Rule 檢視列出，`readiness` 和交接不列；(f) 比例的分子、分母和 D402 相同，沒有數值片段的既有資料提示數是 0；(g) 用 w06-record §7 的 statement 做 fixture：只有錨點的 4 條 Rule 沒有提示，引用的數字列在沒有標示的數字裡，標成純文字之後清單是空的；(h) 兩種片段改變 Rule 的 digest，有測試；(i) skill 照 D413 改；RFC 照實作補上推得的細節 | 完成（2026-12-15，#175）：`fragments.ts`、`normalization.ts`，沒有標示的數字的 `code` 是 `semantic.text_number_unmarked`，Rule 的讀取多 `unmarkedNumbers`；實作時的判讀列在 PR 的說明和 handoff §3；`specdesk-spec` 的 Rule 沒有改標（等 owner 決定） |

### S-01：檢查能力的 spike

- **在 W-03 之後**（D345）。owner 在 2026-12-08 決定先做 spike 再決定，不是實作項目；要不要納入實作、排在哪裡，由 owner 看了報告之後決定。
- spike 的結果可能修訂 D263、D243、D313；修訂要 owner 確認、記進 decisions.md 之後才算數，在那之前這三個決定照舊。
- 2026-12-15 owner 決定（「照建議訂」）：D416–D420。修訂 D243 第 4 點（D416、D417）、D263 的固定說明和 D405 第 (3) 點（D418）；D313 不變（D420）。沒有排進新的實作項目：產品只改了固定說明的常數；skill 的 Lifecycle 部分在 P1-29。
- 2026-12-15 評估報告時多找到的兩組上限（Lifecycle 檢查、公式證明）照 owner 的決定改成平台設定，預設值量過之後定（D421）：`SPECDESK_LIFECYCLE_WORK_LIMIT` 預設 4,000,000，`SPECDESK_PROOF_CASE_LIMIT` 預設 4,096；依據在 [11](../rfc/domains/11-semantic-spec.md) §7.2「上限」和 §6「證明的上限」。不屬於第 1 階段的工作項目。

| 編號 | 工作 | 依據 | 相依 | 產出 | 狀態 |
| --- | --- | --- | --- | --- | --- |
| S-01 | **檢查能力的 spike**：(1) Lifecycle 的有限資料變數（列舉、有上限的計數器，例如重試最多 3 次）~~和 guard 抽象（決策表條件當布林狀態一起探索）~~（2026-12-13 由 D396 移到 W-05，直接排進計畫）；時間仍用事件表示，不做 timed automata。(2) 跨 aggregate 的 `ref`、`forall` 和外層引用（D313 延後的部分） | D345、D263、D243、D313、D396 | W-03、W-05 | 研究報告和建議：能不能做、代價、對既有決定的修訂提案；owner 決定是否修訂 D263、D243、D313，以及是否納入實作 | 完成（2026-12-15，#178）：[報告](../research/2026-12-15-s01-checking-capability-spike/README.md)；~~結論和建議是提案，等 owner 決定~~ 2026-12-15 owner 決定，記成 D416–D420 |

### 第 1 階段剩下的項目

W-03、W-06、W-07、W-05、W-08 和 S-01 全部完成之後才繼續：~~P1-02~~（2026-12-16 完成：[對照表](../../tests/spec-tool-regression.md)照基礎重構之後的格式改寫，73 個案例裡保留 7、改寫 39、不搬 27；保留和改寫的 46 個搬成 `tests/spec-tool-regression.test.ts`，見 handoff §1.2.11）、~~P1-24~~（2026-12-15 完成，#182）、~~P1-27~~（2026-12-16 點名的畫面都做完：Asset、變更集頁的留言串（#185）、Impact 和影響確認（#186）、收件匣（#187）、寫訊息時挑提及對象（#189）、主題和範例資料的面板（#190）、變更集頁的 `readiness`（#192，owner 選定按「檢查」才讀）；畫面沒有在真的瀏覽器裡看過，沒有做的見 handoff §1.2.10）、~~P1-28~~（2026-12-15 完成，#184；`{scope:"workspace"}` 錨點除外）、~~P1-29（結構化內文以外的部分）~~（2026-12-15 完成，#183）、~~P1-31~~（2026-12-16 完成：[驗收報告](p1-31-acceptance.md)；語意規格分頁可以在節點上開留言串（D422），結束條件 3 補上 slice A 的 Rule 和 C2、C3 的測試）、~~P1-33~~（2026-12-15 完成，#181）。~~P1-16、P1-25、P1-26~~ 在 W-03 做完（D363）。

- ~~P1-16、P1-25、P1-26、P1-29 和結構化內文有關的部分已經拉進 W-03（W-03h、W-03i、W-03j），恢復時只做剩下的部分；範圍在 W-03 的設計確認時寫清楚（D320）。~~ 2026-12-09 確認範圍（D363）：P1-16、P1-25、P1-26 整項在 W-03（W-03h1–h3、W-03i1–i2）做完；P1-29 只有結構化內文的部分在 W-03j，恢復時做剩下的部分（D320）。
- P1-02：照 D335 改寫對照表，涵蓋 spec-tool 的使用情境，每個案例標明保留、改寫或不搬，不要求和 spec-tool 行為一致；對照表要照 F 之後的新格式改寫（例如 U2、U3、K4、G3、Y1–Y7）。D336 之後 Contract、Clause 和互轉的案例（K 系列的 Contract 部分、Y1–Y8）改成「改寫」或「不搬」，步驟順序的案例照 D331 改成「結構上不可能」。 2026-12-16 實作：對照表照這一段改寫；K1、K3–K6 和 Y1–Y7 是「改寫」，K2、Y8 是「不搬」，S5（步驟順序）是「改寫」成結構上不可能、P4（步驟順序的補償）是「不搬」；每個案例只有一種處理。產品程式沒有改。
- P1-24：改名不再需要先套用改名（D323），行為差異以元素 ID 對齊；恢復前照 D323 改寫驗收。 2026-12-15 實作（#182）：驗收照 D323 改寫（改名是「相同」，換 ID 算差異）；比較函式（`compareLifecycleBehavior`、`analyzeTestPlanImpact`）已經在 bedrock，這次做 specdesk 的組合（`lifecycle-impact.ts`），接上 `get_impact` 和影響確認的讀取，bedrock 沒有改。Workbench 的顯示在 P1-27。
- P1-33：跨模型的 guard 檢查裡和 specdesk 概念無關的部分照 D325 放進 bedrock。2026-12-15 實作（#181）：通用的兩半（可達快照的投影、排除區域）W-03 時已經在 bedrock，這次只做 specdesk 的組合，bedrock 沒有改。

## 之後的工作

2026-12-07 的決定（D312–D335）帶出的工作都已經排進上一節「恢復第 1 階段之前」。

- P1-31 之後的實作（D423、D425、D427、D429，順序和範圍見 handoff §2.1 第 11 點）：2026-12-16 owner 指定開始，各自一個 PR。D423（範圍外公式的已知矛盾擋交接，18 §2.1）、D425（MCP 讀取補上決策表檢查、邊界和建議列，加測試依據覆蓋的讀取工具 `get_coverage`，24 §1）、D427（整合層檢查和 `eventPath` 重放的上限跟著 `SPECDESK_LIFECYCLE_WORK_LIMIT` 走，11 §7.2）、D429（狀態謂詞 `enabled`、`deadEnd` 照 guard 判斷，11 §7.4）完成（2026-12-16，handoff §1.2.13）。不屬於第 1 階段的工作項目。
- 覆蓋報告的最強證據層級（D451 第 (6) 點，11 §6「每條 Rule 最強的層級」）：每條 Rule 另外顯示依據裡最強的層級（結構正確、例子求值一致、抽樣通過、證明），摘要依最強層級分別數已覆蓋的 Rule；覆蓋的定義不變（D264）。每筆依據已經帶層級（`src/platform/semantic/coverage.ts` 的 `EvidenceLevel`），要加的是 Rule 和摘要這兩層，以及 Workbench、`get_coverage` 和交接的顯示。2026-12-17 實作（#247）：覆蓋報告的列加 `strongestLevel`（沒有依據時沒有），摘要加 `byLevel`（四個層級都列，加起來等於 `covered`）；Workbench 的追溯矩陣、`get_coverage` 顯示兩者，交接（`get_implementation_context`）只在 Rule 的項目帶 `strongestLevel`，沒有依最強層級的摘要。不屬於第 1 階段的工作項目。
- 交接的 `readiness` 標出 base 上就有的項目（B1 a，D459，18 §2「base 上就有的項目」；來源是 Issue #263）：來源是變更集時，`readiness` 裡由 validate 的診斷和覆蓋報告來的每一項和變更集的 base 比，相同的標 `preExisting`；比對規則和 `validate_change_set` 相同，`unresolved` 的對應項目一起標，`readiness` 另外帶 `base`。阻擋和建議的分法、豁免的判斷都不變；開著的阻擋性留言串不標。排程：B1 → 下面的「範例的目標、命中和斷言」→ D457 的改版，三項都會改到覆蓋和 `readiness`。狀態：完成：#277（交接的 `readiness` 和 `unresolved` 在變更集的預覽裡標 `preExisting`、帶 `base`，和 `validate_change_set` 共用比對；Workbench 畫面還沒有顯示；D459）。不屬於第 1 階段的工作項目。
- Workbench 的 Decision 種類表單（B2 a，owner 2026-12-17 選定，原文在 Issue #264；11 §7.4「豁免已知矛盾」、27 §3、§4，D265、D276、D278、D329、D353、D357、D410）：解決錨定在語意節點或例子列上的留言串時，Decision 可以選純文字、接受為驗證依據（只在 Rule 上）、豁免已知矛盾（從留言串錨定的節點在看的版本裡的已知矛盾挑一個；錨定在例子列上的只能挑那一列的）；伺服器照 11 §7.4 拒絕時，原因照介面語言顯示在表單裡。後端（`src/platform/reviews/decision-binding.ts`、`src/platform/handoff/waivers.ts`）不變，照現在的問題分級做，D472 不在這一項。排程：B1 之後、B3 之前（Issue #264）。畫面的判讀由 owner 2026-12-19 在對話中確認：一次挑一個矛盾（單選）；不提供不指定矛盾的「豁免全部」；Workbench 的節點檢視多 `contradictions` 欄位。狀態：完成：#279（表單的三種種類、挑要豁免的矛盾、拒絕原因的顯示、記錄的種類和豁免的矛盾顯示在留言串上；Workbench 的節點檢視加 `contradictions`；D265、D278、D329）。不屬於第 1 階段的工作項目。
- 讀取工具統一收 `at`（B3 a'，owner 2026-12-17 選定，原文在 Issue #265；24 §1，D84、D165、D223；來源是 [spec-migration-record.md](spec-migration-record.md) §4.4）：讀內容的 MCP 工具統一收 `at: { changeSetId } | { branch }`，讀長期分支（例如 main）不用先開變更集；舊的頂層 `changeSetId` 暫時當成 `at: { changeSetId }` 的別名；以變更集為對象的工具（validate、`get_changes`、`get_impact`、寫入等）照 D223 維持頂層的 `changeSetId`。skill 和工具說明在同一個 PR 更新。排程：B2 之後（Issue #265）。狀態：完成：#281（讀語意節點、試算、衍生 Scenario、範例資料、主題和 Asset 的 13 個工具收 `at`；`{ branch }` 照交接的來源規則從 Git 物件讀，讀到的 revision 和同步在同一個 commit、沒有改過那份資源的變更集相同；`at` 和頂層 `changeSetId` 都給時拒絕；D84、D165、D223）。owner 2026-12-19 在對話中決定：`get_workspace_settings`（頂層 `branch`）和 `get_change_set_workspace_settings`（`changeSetId`）維持現狀，不統一成 `at`；`get_review_thread` 不改參數，skill 和工具說明寫明它不收來源（留言串不綁版本，27 §1），帶了 `changeSetId` 會被拒絕。舊的頂層 `changeSetId` 別名什麼時候移除還沒定（Issue 只寫「暫時」）。2026-12-29 已移除（spec-migration-record §4.8）。不屬於第 1 階段的工作項目。
- 範例的目標、命中和斷言（D455 第 (1) 點，11 §6「範例的目標、命中和斷言」；來源是 Issue #251 第一段）：覆蓋報告另外分開報每個主張目標的命中、斷言和結果，只加報告，不加 gate；覆蓋的定義（D264）和最強證據層級（D451 第 (6) 點）不變。範圍：
  - 主張目標用既有的元素 ID 和認得出的位置定位（公式或 Predicate 的門檻、決策表分支的輸出、狀態路徑的結果），不從自然語言猜規則；命中看列實際命中的決策表分支，不看輸出碰巧相同。驗收：兩列都命中同一個分支時，另一個走得到的分支仍顯示沒命中。
  - 每個目標分得出沒命中、命中了但缺對應的預期值、有預期值但求不出值或分析沒有完成、不符、通過；經證實走不到和還沒檢查分開；文字義務標明沒有建模或要人工檢查；沿用既有的比對結果和證據層級。驗收：同一組列依序不填預期值、讓模型缺輸入、填錯、填對，結果分得出來；一列通過不會蓋掉另一列的不符；重放成功不會替沒檢查的效果加分。
  - 缺口放回既有的覆蓋和 Rule 檢視（Workbench 的追溯矩陣、`get_coverage`），每個缺口指得出目標和有關的 Scenario 列；推得出候選輸入時沿用既有的建議例子列，預期值留給作者照規格填。驗收：完整的決策表照樣可以同時顯示「拒絕分支沒有例子」（決策表檢查器給的證明層級照舊）；補了命中那個分支、有對應的預期值而且通過的列之後，這個缺口才消失。
  - 排程：在目前的四個 bug PR 和 B1–B3（`readiness` 的 `preExisting`、Decision 種類的表單、讀取工具的 `at`）之後。覆蓋報告的形狀會變，欄位名稱實作時定。
  - 實作的起點（main `ddef1b8`）：`bedrock/decision` 的 `matchDecisionTable` 已經回傳 `matched`、`deciding`（`src/platform/semantic/expression-reads.ts:287` 有用）；範例檢查只留輸出（`src/platform/semantic/examples-check.ts:616-617`）；覆蓋裡決策表通過檢查器就給 `proved` 的依據，不看拒絕分支有沒有例子（`src/platform/semantic/coverage.ts:790-795`）。
  - owner 2026-12-19 確認（D476）：(A) 間接的檢查算斷言：「算，預期值的計算經過它就算」（表的輸出欄算到決定結果的分支、guard 步驟、invariant 隱含 true 都算）。(B) 決策表分支沒命中時：「先不附，只指出目標」；「依分支條件產生會命中的輸入」記進 [backlog](../rfc/backlog.md) §11，之後要做再設計。(C) 結果的歸屬：「通過傳給全部，不符只給直接目標」；上游經過的定義標 `inconclusive`（有關的列不符，無法判斷），排序和摘要的 counts 一起改。
  - 狀態：完成：#282（覆蓋報告每條 Rule 帶 `exampleTargets`，摘要帶 `exampleTargets`；目標是公式、Predicate、門檻、決策表分支、guard、invariant 錨點，命中和經過只算實際讀到值的定義，結果照上面 A–C；追溯矩陣和 `get_coverage` 顯示，覆蓋的依據、層級、診斷和交接不變；D464 的操作目標等操作實作，D472 的 G2 設定屬於建模擴充第 0 步；D455）。不屬於第 1 階段的工作項目。
- RFC 的「已轉移」標示和凍結的檢查（D456 第 (1) 點，26 §3）：轉移的變更集 merge 進 `specdesk-spec` 之後，RFC 那一節標「已轉移」並凍結，內容以規格為準；標示和凍結的檢查（例如 `docs/rfc/tools/check.mjs` 擋已轉移章節的內容修改）一起做。已經 merge 的章節列在 [spec-migration-record.md](spec-migration-record.md) §2。標示和檢查的寫法做的時候定。排程：owner 沒有指定。不屬於第 1 階段的工作項目。
  - 狀態：完成：#285（owner 2026-12-19 選了「同步完才凍結」和「標題加標記，內容存摘要」：章節標題標 `〔已轉移：specdesk-spec <commit>〕` 或 `〔已轉移、待同步：specdesk-spec <commit>〕`，凍結章節的內容 sha256 記在 `docs/rfc/migrated-frozen.json`，`check.mjs` 比對，邏輯在 `scripts/rfc-migrated.mjs`，測試在 `tests/rfc-check.test.ts`；凍結 22 §1.2、29 §4，10–14 章、22 §3、23 §3 和 23 §5 待同步，對照見 spec-migration-record §2；D456）。
- D283 的計數表（D456 第 (3) 點，26 §3）：服務在資料庫記寫入被拒的「原因代碼 × 日期 × 專案」，不記內容，只給平台管理者看（D283）。轉移期間的寫入被拒另外從 [spec-migration-record.md](spec-migration-record.md) §4.1 回填（D456 第 (3) 點）。排程：在目前的佇列之後。不屬於第 1 階段的工作項目。
  - 狀態：完成：#286（Issue #267 B；migration 22 的 `rejection_counts`：專案 × UTC 日期 × 頂層代碼的次數，加上診斷碼的次數，不記內容；寫規格內容、設定（MCP 的寫入工具和 HTTP 的 Asset、Workspace 設定寫入）、merge 和分支合併被拒時記，只算允許清單裡規格內容或規則造成的代碼，不等寫完就回應；`GET /api/platform/rejection-counts` 只給平台管理員，`writes`、`merges`、`branchMerges` 分開列；專案刪除時一起刪；`specdesk project rejections backfill <slug> spec-migration-2026-12-17 [--dry-run]` 回填 §4.1 的寫入被拒 4 次、merge 被拒 2 次，同一份只回填一次，記進平台 audit log；D283、D456 (3)、D462、D480）。
- 規格大綱與 Feature 頁的改版（D457，11 §2「Feature 的關鍵情境」、§6「規格大綱」「章」「Feature 頁」）：範圍：
  - 大綱：最前面是「使用者目標」區（Story 連到它推動的 Feature）；正文是章 → Feature → Rule，Scenario 從大綱樹拿掉；沒有分章的 Feature 放在最後的「未分章」組；附錄 A 是詞彙表（全部名詞，照名稱排序，可以篩選），附錄 B 是狀態模型（Lifecycle）。UI、API、文案的附錄不在這一項。
  - 章：選填、只有一層的分組；Feature 帶所屬章和由工具配發的 rank（比照 Rule），章的順序是一份有順序的清單。~~欄位名稱、放在哪個檔案和 MCP 的寫法設計時定，RFC 補上之後再實作。~~ 2026-12-18 由 D460 定了（11 §6「章」）：`semantic/chapters.json`、Feature 的 `chapter` 和 `rank`、`write_semantic_nodes` 的 `chapters` 操作。
  - 關鍵情境：Feature 上有順序的清單，取代 `mainScenario`（D436）和後備（D439 第 (5) 點）；不算進 digest。~~已經寫了 `mainScenario` 的 Feature 怎麼轉，設計時提出。~~ 2026-12-18 由 D460 定了（11 §2「Feature 的關鍵情境」）：欄位是 `keyScenarios`，讀取暫時把 `mainScenario` 當成一項的清單，`specdesk-spec` 由 homelab 用變更集改。這個相容 2026-12-29 已移除。
  - Feature 頁：情境切換器（預設「全部」，關鍵情境各一個分頁，其他收進選單，手機上是下拉選單）；列出有關的 Rule、名詞、Lifecycle，切到情境時有關的亮起、其他變淡，「只看相關」的開關；Rule 的強弱兩種關聯、名詞的引用、Lifecycle 的路徑上色照 11 §6「Feature 頁」。
  - 作者模式的提示（為什麼檢查不了，不寫欄位沒填）、作者模式每條 Rule 的結果和正確性優先的頁首摘要、閱讀模式的「已驗證／有不符／部分驗證／只有文字」標記（「部分驗證」由 D460 加上）：資料都來自 D455 第 (1) 點的報告，所以排在上面「範例的目標、命中和斷言」之後。章、附錄、情境切換器和閱讀模式的其他部分不依賴那份報告，可以先做。
  - 不加寫入時必填的欄位（D457 第 (5) 點）。替 Feature 填章、替 Scenario 補 `eventPath` 和名詞引用是 homelab 用變更集做的內容工作，不在這一項。
  - 排程：owner 沒有直接指定；B1 那一項寫的順序是 B1 → 範例的目標、命中和斷言 → 這一項。不屬於第 1 階段的工作項目。
  - 狀態：完成：#283（`semantic/chapters.json` 和 `write_semantic_nodes` 的 `chapters` 操作；Feature 的 `chapter`、`rank`、`keyScenarios`，舊的 `mainScenario` 讀成一項的清單、寫入拒絕；`get_semantic_outline` 照章排；Workbench 的大綱改成使用者目標、章、附錄；Feature 頁的情境切換器、強弱關聯、「只看相關」、正確性標記和作者模式的結果與提示；D457、D460）。
- 規格頁的大綱改版（D598，11 §6「規格大綱」；[#407 的需求](https://github.com/DevilTea/specdesk/issues/407#issuecomment-8307483883)）：分兩個 PR，第一個先做。
  - 第一個：窄畫面一次只看一層（點節點後內容取代大綱，按「大綱」或瀏覽器的上一頁回到原本的捲動位置，可以直接看下一個節點）；大綱跟著目前的節點（展開它所在的地方，捲到看得見）。
  - 第二個：D598 的類別、收合、篩選；篩選結果每組先列 10 筆，Rule 的文字最多兩行；長清單分批列出；打開節點時大綱切到它的類別。
  - 驗收照需求「怎樣算完成」：用規格 commit `74f681e8`，進規格頁 DOM 元素 3,000 個以下，手機模擬（412 px、CPU 放慢 4 倍）2 秒內、最長的 long task 0.5 秒以下；412 px 點任何一類的節點或用連結打開，不用捲動就看得到標題，回大綱時捲動位置不變；桌面用連結打開任何一類的節點時，大綱裡看得到它，而且標示為目前的節點；篩選找得到還沒畫出來的節點；鍵盤、焦點和螢幕閱讀器的名稱不比現在差。追溯矩陣不在範圍內。
  - 排程：owner 2027-01-02 同意排在狀態模型的正式對照前面。不屬於第 1 階段的工作項目。
- 交接的自選材料（D458，18 §1、§2「材料種類」）：交接改成「取用規格材料」，呼叫時可以指定要哪幾類材料（例如 Rule、Scenario、Lifecycle、名詞和定義、Decision、範例資料、readiness），沒有指定時照現在的展開規則全給；範圍、`pinned`、摘要加 `uri`、分頁不變。~~工具改名、參數的形狀、只選部分材料時 `pinned` 怎麼記、`get_test_basis` 要不要併進來，做這一項時再定（D458 第 (3) 點）。~~ 2026-12-18 由 D461 定了：工具改名為 `get_spec_materials`、選填的參數 `materials`、`pinned` 只記選到的材料、不另外做 `get_test_basis`（18 §1、§2）。實作的起點（main `c713444`）：`get_implementation_context` 的展開規則固定，沒有挑材料種類的參數（`src/mcp/tools.ts`）。排程：owner 沒有指定，計畫和 Issue 都沒有寫它和其他項目的先後（handoff §2.1 第 16 點）。不屬於第 1 階段的工作項目。
  - 狀態：完成：#284（MCP 工具改名為 `get_spec_materials`，舊名 `get_implementation_context` 不列出、呼叫時拒絕並指向新名；選填的 `materials` 照白名單只帶選到的材料，MCP 和 HTTP 都收；表頭、範圍節點、Lifecycle 範圍展開到的 Feature、`references` 和動機 Story 一律帶；`pinned` 只記選到的材料，選了 `readiness` 時全記，`contextId` 算進材料清單，`uri` 帶材料清單；留言串、Decision、覆蓋和 `readiness` 不隨選了哪些材料改變；skill 和工具說明跟著改；D458、D461、D478）。
- 拿掉核心的 Partition（D475 (7)；20 §5、§6，18 §2）：拿掉 Workspace 設定的 `partitions`、初始化建立的 `default`、取用材料的 Partition 範圍，以及相關的測試和 MCP 工具描述。應用本身跟著第 2 階段的 UI 模組做（[phase-2](phase-2.md) P2-01），不在這一項。驗收條件照 20 §5、§6 和 D475 (8) 推：初始化之後的 Workspace 設定沒有 `partitions`；`add_partition`、`rename_partition`、`remove_partition` 這三種操作不再接受；錯誤代碼和訊息裡沒有 Partition；`schemaVersion` 維持 1，沒有升級程式；`specdesk-spec` 的 `partitions` 拿掉之後，homelab 照常讀得到設定。
  - 實作的起點（main `8489bb16`，`grep -rn -i partition src/ server/ app/ bin/ tests/`）：
    - Workspace 設定：`src/platform/workspace/settings.ts` 的 `partitions` 欄位（`PartitionEntry` :74、:85，`DEFAULT_PARTITION_NAME` :116）、初始化建立 `default`（:173、:183）、驗證和 `workspace.no_partition` 等錯誤（:210、:274–:287）、`add_partition`／`rename_partition`／`remove_partition`（`SETTINGS_CHANGE_OPS` :370、`applySettingsChange` :376 起）、名稱正規化（:469–:487、:599–:601）；檔頭註解 :9、:25、:30。
    - 伺服器：`src/server/projects/workspace-settings.ts` 回傳的 `partitionId`、`assignedPartitionIds`（:155–:158、:781–:825），註解 :51、:82；`src/server/workspace-settings-http.ts:27` 的回應說明；`src/domain/workspace/schema.ts:12` 的註解。
    - MCP 工具描述：`src/mcp/tools.ts:321`（Workspace 配置工具列了三種 Partition 操作）、:612（範例資料「belongs to no Partition」）、:683（主題「belongs to no Partition」）。
    - 取用材料的 Partition 範圍：程式沒有做，範圍只接受 Feature、Rule、Scenario、Lifecycle；只有 `src/platform/handoff/expansion.ts:14` 的註解提到。
    - 只在註解或訊息提到：`src/platform/topics/topic.ts:23、:74` 和 `src/platform/fixtures/fixture.ts:13、:52`（拒絕 `partitionId` 欄位的訊息）、`src/platform/semantic/traceability-view.ts:27–:28`、`app/components/spec/SpecTraceabilityMatrix.vue:24`、`src/server/projects/reviews.ts:69`（D424 的錨點說明）。
    - Workbench 文案：`app/i18n/locales/zh-TW.json`、`en-US.json` 的 `workspace.*partition*` 錯誤訊息（zh-TW :230–:247）和範例資料、主題的 `unknown_field`（:751、:774）；`tests/support/i18n-allowlist.mjs:52–:53` 的「Partition」例外。
    - skill：`skills/specdesk-semantic-spec/authoring.md:179`（介面 Feature 標 `uiNotNeeded` 的指引提到 Partition 分配，D407 之後改成應用）。
    - 測試：`tests/support/workspace-layout.ts`（`TEST_DEFAULT_PARTITION_ID` :49–:50）、`tests/fixtures/workbench-workspace/workspace.json`；用到 `partitions` 最多的是 `tests/workspace-settings.test.ts`（43 處）、`tests/platform-projects-workspace-config.test.ts`（27）、`tests/platform-projects-change-sets-write-recovery.test.ts`（27）、`tests/platform-projects-change-sets-backup-recovery.test.ts`（19）、`tests/platform-projects-change-sets-basics.test.ts`（15）、`tests/platform-projects-change-sets-signed-backups.test.ts`（15）、`tests/platform-projects-change-sets-divergence.test.ts`（12），另外十幾個檔案各 1–6 處。
  - 已經初始化的 Workspace（例如 homelab 的 `specdesk-spec`）的 `workspace.json` 帶著 `partitions`，設定的驗證只收認得的欄位（`settings.ts:210`）：照 D475 (8)，`schemaVersion` 維持 1、不寫升級程式（D112、D162）；由一次性的腳本，或 homelab 的 Agent 開變更集，拿掉 `specdesk-spec` 的 `partitions`。~~設定照舊只收認得的欄位，所以新版部署到 homelab 之前或同時要拿掉，否則新版讀不到這份設定（推論，沒有實際試過）。~~ 2026-12-19 owner 在對話中選了「暫時忽略並警告，寫入時拿掉」：新版讀到頂層的 `partitions` 時不拒絕，忽略它、給提醒，下一次寫設定時拿掉；其他不認得的欄位照舊拒絕。所以新版可以先部署，`specdesk-spec` 之後再拿掉。這是暫時的相容，記在 [spec-migration-record.md](spec-migration-record.md) §4.8，2026-12-29 已移除。
  - 排程：在「交接的自選材料」（#269）之後、「建模擴充」之前（D475 (7)）。不屬於第 1 階段的工作項目。
  - 狀態：完成：#287（Workspace 設定沒有 `partitions`，初始化不建立 `default`；三種 Partition 的修改在輸入檢查回 `malformed_payload`，訊息說明已經拿掉；拿掉 `partitionId`、`assignedPartitionIds` 和 Partition 的錯誤代碼、MCP 說明、Workbench 文案、skill、測試 fixture 和 support；範例資料、主題的不認得欄位訊息不再提 Partition；舊的 `partitions` 讀到時忽略、提醒 `workspace.ignored_field`、寫入時拿掉（spec-migration-record §4.8）；D475 (7)、(8)）。
- 建模擴充（D463–D468、D471、D472；D473 排程；設計見 [research/modeling-extension](../rfc/research/modeling-extension.md) §11）：把規格裡有檢查價值的部分建模，並統一問題擋在哪個階段。每一步是一個工作項目，各自一個 PR、附回歸測試，驗收條件照 RFC 和設計文件的例子推；工作量排進來時逐項估。順序：
  0. 分級統一（D472，21 §4「問題的分級」）：寫入時只拒絕 A 級，B 級改由 validate 擋 merge；merge 擋新造成的已知矛盾（和目標分支 merge 前的狀態比，比對方式同 D459）；覆蓋缺口的 Workspace 設定；設計 §13.4 列的程式和條文修正。後面每一步的新檢查都照這套分級，所以先做。
  1. 型別（D465、D466、D467 的型別，11 §2「`type` 的寫法」）：`duration`、`instant`、`text`、`set`，涵蓋 bedrock/expression、名詞的型別、MCP、例子表、範例資料；同時量集合的證明規模（36 個值的逐值運算、`count`）。
  2. 定義組合（D468）：名詞的 `definedBy`、`{ output }` 引用、例子表的 `{ noun }` 預期欄、依賴圖和 Impact（21 §5）。
  3. ref 和量詞（D467）：list 的識別欄位、`ref`、`forall`、`exists`、`unionOver`、參照完整性、證明上限的回報。
  4. 操作（D463，11 §2「操作」、§7.3）：節點、結果、四種錨點、合成和它的檢查、`{ operation: true }` 輸入欄、運算式讀 Lifecycle 狀態。
  5. 例子表的結果和 after（D464，11 §2「受測的操作和結果」）：`{ outcome }`、`{ after }` 欄，接 D455 的報告。也要處理有操作欄的決策表：第 4 步的例子列給不了操作欄的值，`examples-check.ts` 當成這一列沒給，D380 的預期輸出比對不套用（11 §7.3 的現況）。
  6. Lifecycle 的接合（D463 第 (4) 點，11 §7.4）：結果觸發事件、`whenUnavailable`、`creates`、由操作推出 guard 的區域、guard 抽象的「值會被操作改」標記。
  7. 結論衝突的比對（D464 第 (2) 點）。
  - 第 7 步之後、第 8 步之前（D496）：
    - 盤點：唯讀看 `specdesk-spec` 現有的 Rule，把只有文字的分成現有格式寫得出來、缺格式、不是邏輯；統計每一種缺口有多少條。
      - 狀態：完成（[research/logic-inventory](../rfc/research/logic-inventory.md)）：自家規格的邏輯 Rule 有 58% 現有格式寫得出來，三個外部領域是 60%。
    - 補格式：照盤點的結果設計，每一種寫明檢查到哪一層、Workbench 怎麼呈現。owner 2026-12-22 決定全部都做（D497–D501）。設計見 [research/logic-extension](../rfc/research/logic-extension.md)，每一組是一個工作項目、各自一個 PR，驗收拿設計 §17 的規則和反例：
      - 組 0 地基（D499）→ 組 1 資料形狀和基本文字（D498）→ 組 2 清單的一筆（D498 (2)）→ 組 3 操作的輸出和清單增減 → 組 5 比兩組值 → 組 6 其餘的文字 → 組 7 沿 `ref` 走和範圍 → 第 8 步 → 組 8 日曆（D500）→ 組 9 累算 → 組 10 同時做。2026-12-25 起先出一版（D522）：組 3 做完 → 第 8 步的 skill 改寫和升級說明 → 出版；組 4–7 排到下一版。出版後先用它改寫 `specdesk-spec`，同時改組 4 的設計；組 5–7 照改寫時卡住的 Rule 數量排先後（D532）。組 8–10 的順序不變。
      - 組 4 狀態模型（D501、D502）：設計見 [research/state-model](../rfc/research/state-model.md)，語意經過三次獨立複查；技術驗證（2026-12-23）照當時的設計不通過，owner 決定了三題（D503），照結果改了設計。2026-12-27 通過獨立的驗算，定案（D553–D564、D566、D567；驗算之後收緊的兩處，D555 (10) 和 D559，還沒對照），語意在 [17](../rfc/domains/17-state-model.md)，工作項目 4a（三個 PR）、4b、4c 和驗收條件在 [state-model.md](state-model.md)；4a (1) 格式和寫法檢查做完，其他還沒實作。D503 (3) 單獨做（#369）；可以和組 5–7 同時進行。
      - 組 0 拆成 0a（檢查搬到背景）和 0b（求解器的改良、「限定大小」的層級）。0a 再拆成幾步，每一步可以各自 merge，中間不會少報：
        - 0a-1 主張的引擎：每個主張只拿自己讀的內容去算、照內容快取，在 worker thread 算；等的時候不佔讀鎖和 git 鎖，慢的主張不擋別的 Workspace；呼叫端照舊等到算完。
        - 0a-2 不等：太大，再拆成兩步，順序不能反（擋得住的地方先認得「還在算」，寫入才能不等）：
          - 0a-2a 主張的狀態和背景計算：寫入、同步之後和伺服器重開時在背景排隊，沒有人要的停掉；validate 標狀態、可以帶 `wait`；merge、合併變更集和分支合併在影響到的主張沒有結果時回 `checksPending`，不佔鎖；主張數量的上限 `SPECDESK_CLAIM_LIMIT`；worker 沒有結果的專用代碼。寫入的回應、交接和其他讀取照舊等到算完。
          - 0a-2b 寫入不等：寫入回應列出影響到的主張；交接和 G2 寫「還在算」；讀節點、覆蓋、追溯、豁免和 Workbench 的檢視在還沒算完時怎麼回；skill 裡讀寫入回應的步驟。做法〔推得：D499〕：
            - 交接最多等 40 秒，還沒算完回 409 `handoff.checks_pending` 和還剩幾個。
            - 只看交接範圍內的主張；範圍外的還沒算完或算不出來都不擋。
            - 寫入回應的「這次影響到」包含讀到它的別的 Rule 的主張；欄位沿用 validate 的 `checks`。
            - **做到哪裡**（2026-12-23，#307）：下面「完成」的都有程式和測試。每個讀取點怎麼回在 [11](../rfc/domains/11-semantic-spec.md) §6 的表和 [18](../rfc/domains/18-handoff.md) §2.1「還沒算完時」，標〔實作：#307〕。

              | 驗收 | 狀態 | 主要的程式和測試 |
              | --- | --- | --- |
              | 寫入不等，`checks` 列出影響到、還沒有結果的主張（包含讀到它的別的 Rule）；已經有結果的照列 | 完成 | `src/server/projects/semantic.ts`、`workspace-validation.ts` 的 `writtenChecks`；`tests/platform-projects-semantic.test.ts` |
              | 交接（整份、分頁、`uri`）等不到就回 409，不給半份材料；沒有結果是另一個代碼；只看範圍內 | 完成 | `src/platform/handoff/context.ts` 的 `handoffClaims`、`src/server/projects/claim-wait.ts` 的 `whenChecked`；`tests/platform-projects-handoff-checks.test.ts` |
              | 不完整的結果不快取、不能變成「沒有矛盾」：`readiness`、`preExisting`、豁免、覆蓋 | 完成 | 同上，和 `tests/coverage-pending.test.ts`、`tests/platform-projects-reviews.test.ts` |
              | 讀節點、覆蓋、追溯、Feature 頁、Rule 的例子馬上回，沒有結果的標出來，在背景算 | 完成 | `src/platform/semantic/coverage.ts`、`src/server/projects/semantic-views.ts` |
              | Workbench 顯示「還在檢查」並自己重讀；兩個語系的文案 | 完成，在瀏覽器裡看過 | `app/composables/useWhilePending.ts`；`tests/while-pending.test.ts`、`tests/workbench-readiness-browser.test.ts` |
              | MCP 說明、skill | 完成 | `src/mcp/tools.ts`、`skills/specdesk-semantic-spec/` |
              | 隨機對照：只算範圍內和全部算完的交接相同 | 完成 | `tests/handoff-scope-random.test.ts`（產生器在 `tests/support/random-spec.ts`；`HANDOFF_SCOPE_SEEDS` 調大種子數量）。另外和 #303 的程式比過 90 組變更集和 base、約 700 份交接，完全相同 |
              | 每個關鍵行為改壞會紅 | 完成 | 見下面「併進 #304 之後做的」和「獨立 review 之後改的」 |
            - **併進 #304 之後做的**（2026-12-23）：
              - `effectValues`（`effect` 會不會讀到沒給的值）走同一個閘門，寫入回應的 `checks`、交接的範圍和 `SPECDESK_CLAIM_LIMIT` 都算進來。受數量上限管的種類改成對照表，新增種類漏了型別檢查會擋。操作的合成求不出值時的檢查沒有完成不是主張，也不是矛盾，照舊列在 `readiness` 的 advisory。
              - 清掉產品走不到的分支：驗證的樣本預算（一直是無限）、寫入時「沒有結果」的診斷、`validationOf`。快取的測試改成數檢查真的跑了幾次；原本攔的函式產品已經不呼叫，那個測試永遠不會失敗。
              - 改壞證明補齊，都會紅：豁免不等就拒絕、豁免等了別的節點、節點檢視的標示不見、關閉之後還留在背景（讀取、交接、兩者要過的舊版本）、寫入之後舊版本沒放掉、等待的計時器沒清、建議列的預算、`effectValues` 的閘門和上限、隨機對照的三種範圍漏掉。
              - 隨機對照原本抓不到範圍漏掉一種主張：比較的兩邊用同一個範圍，會一起漏。改成另外和整份驗證比，產生器加上可以沒給的值，預設 16 個種子；跑過 800 個。
              - 隨機對照找到一個 `main` 上就有的錯誤：直接用 Git 推進不合法的決策表時，讀交接裡的那張表是伺服器錯誤。改成回報哪裡不合法。
              - 在瀏覽器裡看過節點頁（兩種模式）、追溯矩陣、Feature 頁、交接準備度和豁免的表單在還沒算完、算完和沒有結果時的樣子，改了兩處：交接準備度收到 409 時會自動再送一次，要等 80 秒才看到原因，改成不自動重送；讀取失敗的提示把和標題不同的原因當成重複拿掉，要展開詳細資料才看得到，改成直接顯示（所有讀取失敗的提示都一樣）。
            - **獨立 review 之後改的**（2026-12-23）：
              - 追溯矩陣的「載入更多」和自動重讀不會互相打斷：正在載入或載入過後面幾頁時不重讀，已經送出的重讀回來也丟掉（`app/composables/useTraceabilityPages.ts`）；不在這一頁的列還在檢查時也會重讀（回應多一個 `checksPending`）。
              - 交接等過之後重新確認權限和來源：等的時候被移出專案、token 失效或變更集關閉，就不給。記錄豁免也一樣。
              - 沒有結果的主張在交接的回應裡只列一次，最多列 100 筆。
              - 讀節點的途中變更集又寫入時，舊版本的主張不留在背景；查不到變更集的狀態時照樣給內容。讀節點、記錄豁免要的主張和交接一樣記在來源和 commit 上，變更集關閉或又寫入時一起放掉。
              - 算完也不會成立的豁免請求馬上拒絕，不等。沒有例子列的 invariant 錨點直接算缺口，不說還在檢查；例子的預算用完時照舊是檢查沒有完成（D276）。
              - 補了改壞證明，都會紅。原本沒有測試守著的三個：豁免等過之後重新確認權限、背景的主張比對 commit、寫入回應的 `checks` 併進診斷少了的主張。
            - **已經決定的判讀**〔推得：D499〕：
              - 交接的 base 上算過沒有結果的主張不擋，那個位置不標 `preExisting`（比照 merge 的「新造成的」）；還沒算完的一樣要等。
              - 記錄豁免時，現在的結果裡已經有那個矛盾就馬上記；沒有才等，最多 40 秒。等過之後重新確認權限。「接受為驗證依據」不等。
              - 沒有別的依據、錨點的主張又還沒有結果的 Rule，覆蓋狀態是新的 `undecided`，不算有依據也不算缺口；摘要多一個 `undecided`。
              - 寫入回應的 `validation` 只列寫到的資源的診斷；別的 Rule 的矛盾只在 validate 列。
              - 讀取完全不等，連很快就算完的也不等；算過沒有結果的，每次讀會再算一次。規格 mutation 是要求了才算，照舊等到算完，沒有時間上限。
              - 伺服器關閉時不拿掉執行主張的地方，之後的主張都是「沒有結果」；拿掉的話會改在主執行緒上算，擋住關閉。
            - **還沒決定**：
              - ~~抽樣找到的反例要不要擋 merge：重放判斷做好之後（0a-3 之前）再問 owner，現在照舊。~~ 2026-12-23 owner 決定擋，可以豁免（D505）。
              - ~~Workbench 重讀 40 次（約 2 分鐘）之後就停，要人重新載入；要不要改成伺服器通知，留給 0a-3。~~ 0a-3b 改成一直讀到算完、越隔越久，不另外做伺服器通知。
              - `main` 上每次都算不出來的主張，每次有人讀到它就會再停掉一次 worker；人多時要不要隔一段時間才重試。
            - **知道、還沒處理的**：交接第一次算整份內容每個節點的 digest 時，處理請求的執行緒停約 0.15 秒（規格 683 條 Rule 時），超過 50 毫秒的目標；不是這一步造成的。
        - 0a-2 已經定的方向：
          - 改到的 Rule 先排隊；超過總預算的是哪些，一律照 ID 的順序決定，同樣的內容結果才相同。0b 讓 bedrock 回報工作量之前，總預算先限制主張的數量（`SPECDESK_CLAIM_LIMIT`，預設 5,000 是估的）；~~0b 有工作量之後，總預算和這個預設值再重新定。~~ 0b-3 量過之後，維持限制數量，預設不變（D507）。
          - worker 沒有結果時 merge 回專用的代碼，和 `checksPending` 分開（0a-1 時是一般的伺服器錯誤）。
          - 每次都讓 worker 死掉的主張（例如記憶體用完）：0a-1 時連修掉它的變更集都不能 merge，因為目標分支那一邊也要算。要有辦法 merge 修正。
          - merge 等主張時還佔著變更集的鎖（0a-1）、目標分支的佇列和寫入閘門，改成先回應、放掉它們。
        - 0a-3 「新造成的」用重放判斷，Workbench 的標記和「算完後 merge」。分成兩個 PR：
          - 0a-3a「新造成的」用重放判斷，抽樣找到的也擋（D505；規則在 [11](../rfc/domains/11-semantic-spec.md) §6「證明和抽樣在哪裡算」）。驗收：反例在目標分支也不成立的不擋、成立的擋；重放不出來時看目標分支有沒有查完；改名、改 enum 的值、加清單的欄位不會讓舊的矛盾變成新的；抽樣和證明找到的一樣擋、一樣可以豁免；`validate_change_set`、交接的 `preExisting` 和 merge 說的一致；重放還沒算完時回 `checksPending`，不說是新的。
          - 0a-3b「算完後 merge」（D506；規則在 [23](../rfc/cross-cutting/23-git-team-server.md) §5 第 7 點）和重讀 40 次之後就停的處理。每個主張的標記（還在算、沒有結果、超過上限）0a-2b 已經做了。驗收：
            - 還沒算完時按了，伺服器算完就 merge，執行的人是按的人；等的時候變更集的鎖和 git 鎖拿得到，目標分支前進也照樣 merge。
            - 等的時候內容換了就不 merge，新的內容核准了也一樣；頁面寫明取消了，用舊的版本再按會拒絕。
            - 算完後有新的矛盾、核准撤回、按的人沒有權限時不 merge，頁面列出原因，重啟也不再試。
            - fetch 失敗這類暫時的失敗自己再試幾次才停；停下來的原因沒能記下時，再按一次會接著做，不會一直顯示在等。
            - 取消之後不會 merge；只有按的人、建立者和有 merge 權限的人能取消。
            - 伺服器關閉再啟動之後接著等，不會 merge 兩次。
            - 已經算完時直接 merge；token 不能用；其他限制沒過時馬上拒絕。
            - Workbench 還有東西在算時一直讀到算完，讀取失敗也再試；分頁在背景時不讀。
            - 沒有做：分支合併的「算完後 merge」；標記裡收著改之前的舊結果（設計草案 [logic-extension](../rfc/research/logic-extension.md) §1.5 的寫法），現在還在算時只標還在算。
        - 0b 分成三個 PR，順序固定：
          - 0b-1 求解器的改良（只動 `bedrock`，主張的意思和寫法不變）：先用變數的界刪掉 or 裡不可能的選項、選項最少的先拆；同一筆裡寫法相同的運算式只翻一次；「有沒有值」這種 0/1 條件寫成不等式。驗收：上下界全部用精確整數；和暴力列舉（含放大到浮點數放不下的數字）、和改良前的求解器對照，結論沒有矛盾；下面記下的例子做得完更多筆；寫錯的主張照樣找得到反例。
          - 0b-2 證據多一層「限定大小」（設計 [logic-extension](../rfc/research/logic-extension.md) §1.3）：從 0 筆往上做、記下做完的最大筆數，沒有 `maxItems` 的清單也查；門檻碰不到時照實寫。
          - 0b-3 ~~`bedrock` 回報工作量，總預算改數工作量，重新定預設值。~~ 量寫入的回應、validate 和全部重算的時間，定總預算。owner 決定維持限制主張的數量，預設 5,000 不變（D507；數字在 [11](../rfc/domains/11-semantic-spec.md) §6）。沒有別的地方要用，所以 `bedrock` 不另外回報工作量〔推得：D507〕。
        - 0b 要處理的例子（#304 review 記下的）：
          - 好幾個可以不給的欄位讓證明提早用完預算。清單 `ls` 有四個 0–1000 的欄位 `q0`–`q3`，`tot` 是 `sum(q0 + q1 + q2 + q3)`，可以不給時每個欄位都寫 `coalesce(q, 0)`。預設上限下證到幾筆、花多久：性質「每一筆的 `q0` 加一，`tot` 不會變小」四個都必填時 5 筆（0.12 秒），都可以不給時只到 1 筆（0.05 秒），2 筆用完預算（0.45 秒）；「`sum(q0)` 不超過 `sum(q0 + q1)`」必填時 8 筆（0.03 秒），可以不給時 3 筆（0.16 秒），5 筆用完預算（1.0 秒）。用完之後照舊抽樣，不會證錯。0b-1 之後，在 specdesk 的預設上限（bedrock 預設的 4 倍）下：前一個可以不給時 8 筆（之前 1 筆），後一個 16 筆以上（之前 4 筆）。
          - 前提裡有除以名詞的條件時，證明層整個不處理，求不出值的輸入證不出不會發生，保守地算檢查沒有完成（D495 (1)）。
        - 狀態：0a-1 完成：#302（證明和抽樣改在 worker thread 算、照內容跨 commit 快取；行為見 [11](../rfc/domains/11-semantic-spec.md) §6「證明和抽樣在哪裡算」；D499）。0a-2a 完成〔實作：#303〕。0a-2b 完成：#307（驗收清單見上面）。0a-3a 完成〔實作：#310〕。0a-3b 完成〔實作：#311〕。0b-1 完成〔實作：#313〕，0b-2 完成〔實作：#314〕，0b-3 完成（只有量測和文件，D507）〔實作：#316〕，組 0 做完。
      - 組 1 太大，拆成四個各自可以 merge 的部分，順序固定；每一部分涵蓋格式版本、檢查、MCP、Workbench、skill 和測試：
        - 1a 基本文字：型別的 `pattern`、`matches`、`foldCase`、文字照碼位的先後。形狀的欄位要用 `pattern`，`loosen` 要能拿掉它，所以排最前面。
        - 1b 沒給的值：純量名詞、list 欄位和公式的 `optional`，`{ absent: true }`、`isPresent`、`coalesce`，「可能讀到沒給的值」的提醒（D 級），決策表輸入欄的「沒有」一格（`bedrock/decision` 升版）。
        - 1c 資料形狀：`record`、欄位用 `{ noun }`、清單裡放清單（別處不能指進去）、`onlyIf`、JSON Schema 的 `if`／`then`、錨點 `shape`。
          - 一個 PR 太大，再拆成三步，順序固定，每一步 merge 之後寫得進去的都檢查得到、讀得到：
            - 1c-1 `record`：名詞、欄位和公式的型別；欄位的型別寫 `{ noun }`，沿用另一個純量或 `record` 名詞；`{ noun, follow }`、`{ formula, follow }` 讀裡面的欄位；`{ record }` 組一筆；兩筆 `record` 用 `eq`、`neq` 比。
            - 1c-2 清單裡的清單：`record` 和清單的欄位可以是清單，或沿用清單名詞；逐筆的運算可以讀 `record` 名詞裡的清單。清單每一筆裡面的清單要等組 2 的巢狀量詞才讀得到，在那之前是「只有宣告」，讀它要拒絕並說明（2a 之後讀得到）。
            - 1c-3 `onlyIf`、JSON Schema 的 `if`／`then`、錨點 `shape`。兩部分互不相依，分成兩個 PR：1c-3a 是 `onlyIf` 和 JSON Schema，1c-3b 是錨點 `shape`。
          - 每一步的驗收：
            - 每一面都做完：格式版本、型別檢查、求值、值域、證明、抽樣、mutant、分支、邊界、性質、JSON Schema；平台的寫入、讀取、名稱和 ID 的換算、公式、例子列、範例資料、`effect`、結論衝突、`definedBy`、決策表的欄、邊界覆蓋、規格 mutation、Lifecycle 的 guard、Impact、交接、Gherkin、切內容；Workbench、兩個語系、MCP 說明、skill、RFC。
            - 隨機產生的定義和獨立的求值器比，產生器造得出這一步的每一種組合；先把關鍵邏輯改壞，確認比得出來。證明的核對涵蓋新的編碼。
            - 寫得進去的模型不能讓驗證、覆蓋、讀取、規格 mutation 丟例外；都有固定的步數上限。
            - 沒用到新格式的既有內容，結果、digest 和效能不變。
            - 結論不隨清單、Rule、欄位和條件寫的順序改變；提醒寫出完整的路徑（例如 `response.status`）。
          - 1c-1 的做法〔推得：D344、D498〕：
            - 型別檢查看得懂 `record`；求值、值域、證明、抽樣、性質、分支和邊界不改寫成巢狀的，由新的 `packages/bedrock/src/expression/lowering.ts` 把定義展開成純量的定義再算，`index.ts` 匯出的函式外面包一層，把輸入、結果、反例和診斷的位置換回作者寫的。沒有 `record` 的定義不經過這一層，結果和效能不變。
            - 展開：名詞 `r` 的欄位變成 `r.a`、`r.c.d`，清單的欄位變成 `response.status`；可以不給的 `record` 多一個 boolean `r#given`，裡面的欄位用型別的 `within`、`tied` 記住受它限制。公式 `f` 每個欄位一個公式，加上 `f#given`、`f#ok`；讀 `f` 的任何欄位都先要 `f#ok` 求得出值（內部的運算 `checked`）。
            - 證明的 `given` 變數、抽樣的樣本和縮小反例都要照 `within`、`tied`，否則會產生不合法的輸入。
            - 展開之後的節點數要有上限，超過是 `DEFINITION_LIMIT`。
          - 1c-1 已經決定的規則〔推得：D467 (3)、D485、D498〕：
            - 讀可以不給的 `record` 裡面的欄位，`record` 沒有值時求不出值，和經過沒有值的 ref 相同；先用 `isPresent` 問那一筆。
            - 組 `record` 時省略可以不給的欄位就是沒有值；省略必填的、寫了不存在的 key 是型別錯誤。
            - `record` 公式有一個欄位求不出值，整筆就求不出值，讀別的欄位也是。
            - `eq` 的兩邊整筆沒有值時求不出值；裡面的欄位兩邊都沒有值算相同。`record` 不能排大小、不能用 `in`。
            - 欄位寫 `{ noun }` 時，那個名詞可以不給，欄位就可以不給，和公式借型別相同。
            - ref 只能在清單的一筆裡面（包括那一筆裡的 `record`），不能在 `record` 名詞裡。
            - 決策表的輸入欄照舊只收純量，要用 `record` 的欄位時先寫成公式。
          - 1c-1 做完的（2026-12-23）：`bedrock/expression` 格式版本 7；平台、Workbench、MCP 說明、skill、RFC 11 §2。實作時另外定的〔推得：D358、D360、D498〕：
            - 整筆比較和選整筆的 `if` 會讓同一個分支展開成很多份，巢狀時份數相乘。走不走得到最多逐份證明 8 次，更多時合成一個問題；合成的比較難證，證不出時照舊是沒有完成。
            - 兩個 `effect` 的比對：有一個欄位求不出值時整筆求不出值，那組輸入不算不一致。
            - 對照：套件和平台各有一個不共用程式碼的求值器，窮舉小的值域和實作比。前提只讓很少的輸入通過時，抽樣可能沒碰到、證明也用完預算，這時照 D360 不報，層級是「抽樣」；測試要求它不能是「已證明」。
            - 2026-12-23 修掉既有的假證明（#304 之後就有，#308 的複查找到）：必填的公式一定沒有值時（例如 `if isPresent(<必填的名詞>) then absent`），值域說 `isPresent` 不可能成立，線性編碼卻把它當成有值；條件讀到它的 `if` 只拿到一支的界，合法的輸入被排除，不成立的主張證得出來。值域的 `raw` 算法改成和編碼一致。測試改成直接比對值域和編碼（`encoding-bounds.unit.test.ts`）：抽到的每一組合法輸入代進編碼的限制都有解，值域說不可能的結論也真的無解，不等剛好碰到反例。
          - 1c-2 做完的（2026-12-24）：`bedrock/expression` 格式版本 8；平台、Workbench、MCP 說明、skill、RFC 11 §2。實作時另外定的〔推得：D467、D485、D508〕：
            - 由 `definedBy` 算出的名詞裡面的清單不能逐筆讀：名詞在編譯時換成它的公式，公式的結果沒有自己的清單輸入。要讀公式取得清單的那個名詞。
            - `effect`、`followUp` 只能照抄或拿掉裡面的清單。所以兩個編譯得過的 `effect` 的清單都有值時一定是同一份，只要比有沒有值；`effect` 編譯不過時列檢查沒有完成。
            - 例子列只差裡面的清單的順序時列檢查沒有完成，因為順序算不算還沒有定。
            - 對照：套件和平台各有一個不共用程式碼的求值器，窮舉小的值域和實作比；改壞的關鍵邏輯都要被抓到。
          - 1c-3a 做完的（2026-12-24）：`bedrock/expression` 格式版本 9；平台、Workbench、MCP 說明、skill、RFC 11 §2。實作時另外定的〔推得：D472、D498、D509〕：
            - 算出的一筆在條件不成立時仍有那個欄位，是超出宣告的型別（`formula.result_out_of_range`，C 級），和其他不合宣告範圍的值相同。同一筆又少了該有的欄位時兩件都報。
            - 看的欄位不是 enum，或沿用的 enum 名詞沒有那個值，是 B 級（`noun.only_if`），修好之前那個欄位當成可以不給。
            - `effect` 的 `map` 只改了看的欄位時，受它決定的欄位照改完的那一筆看；同一個結果的好幾個 `effect` 分開改時，照合起來的那一筆看（D495 (2)）。缺的欄位由改它的 `effect` 報，沒有人改的由改了看的欄位的那個報。
            - `effect` 留下不該有的欄位，要例子列碰到才報（`example.effect_out_of_range`），和其他超出範圍的值相同。
            - 順帶修好：`map` 裡和同一筆的 enum 欄位比較時，用名稱寫的值照那個欄位的 enum 找，不必那個 enum 剛好在別處用到。
            - 對照：套件和平台各有一個不共用程式碼的求值器，窮舉小的值域和實作比；改壞的關鍵邏輯都要被抓到。
          - 1c-3b 做完的（2026-12-24）：錨點 `shape`；平台、覆蓋、追溯矩陣、Feature 頁、交接、Impact、MCP 說明、skill、RFC 11 §6 和 §7.3。實作時另外定的〔推得：D264、D472、D489 (1)、D508〕：
            - 路徑存欄位 ID 的陣列，MCP 寫 `"infeasible.why"`；可以走進清單裡的清單和沿用的名詞，不沿 ref 走。
            - 一條 Rule 對一個名詞只寫一筆，`fields` 至少一個。整數、文字這種沒有欄位的名詞不能錨；之後要放寬不影響既有的內容。
            - 每個欄位都有範例用到才是例子求值一致，可以由不同的範例用到。
            - 「只有宣告」的數法：依據只有形狀的 Rule，摘要的 `shapeOnly`。
          - 還沒決定的問題（建議標在後面，實作到時再定；影響對外格式的先問 owner）：
            - 1c-1：欄位寫 `{ noun }` 指到清單名詞時怎麼辦。1c-2 之前是 B 級，說明清單還不能放進欄位（owner 決定，D504 (2)）。
            - 1c-1：兩個名詞各自寫了相同欄位的 `record` 算不算同一種型別。不算，和 enum 相同，要共用就寫 `{ noun }`（owner 決定，D504 (1)）。清單也不算（owner 決定，D508 (3)）。
            - 1c-1：單調性的結果要不要列 `record` 的欄位。建議：先不列，只是少一項資訊。程式照建議做，之後要加不影響既有的格式。
            - 1c-2：清單每一筆裡面的清單，組 2 之前公式讀不到。照樣收，範例資料和例子列檢查得到，標成「只有宣告」；去讀它是型別錯誤，訊息說要等巢狀量詞（owner 決定，D508 (1)；型別錯誤照 D472 是 B 級）。錨點 `shape` 做到 1c-3 時也要檢查它。
            - 1c-2：含清單的 `record` 能不能用 `eq` 比。組 2 之前是型別錯誤；兩個 `effect` 寫成同一個運算式時算一致，其他列檢查沒有完成（owner 決定，D508 (2)）。
            - 1c-3：`onlyIf` 看的欄位自己可以不給、而且沒有值時：條件不成立，受它限制的欄位不能給（owner 決定，D509）。
        - 1d 收進來的資料：`loosen`。
          - 做完的（2026-12-24）：平台、JSON Schema、Workbench、MCP 說明、skill、RFC 11 §2；`bedrock/expression` 沒有改（換成實際的型別時就放寬）。實作時另外定的〔推得：D313、D472、D504 (1)〕：
            - 名詞自己的型別和欄位的型別都可以寫；公式的型別不行，要先寫成名詞。
            - `maxLength`、`maxItems` 也算範圍，一起放寬；enum 的值不放寬。
            - 清單的識別欄位不能放寬（B 級）。
            - 放寬過的清單不能整份代入嚴格的清單，是型別錯誤（D508 (3)）；要逐筆讀。
        - 狀態：1a 完成：#301（`bedrock/expression` 格式版本 5；樣式用自己的比對器，時間和文字長度成正比，完整的 case folding 資料帶版本；證明、抽樣、mutant、JSON Schema、分級、讀取和交接的 `patterns`、`dataVersions`、Workbench 的說明和例子、MCP 說明、skill、兩個語系的文案；D497、D500）；1b 完成：#304（`bedrock/expression` 格式版本 6、`bedrock/decision` 決策表格式版本 2；`optional`、`isPresent`、`coalesce`、`{ absent: true }`，「會不會讀到沒給的值」的主張和提醒，決策表的「沒有」一格，例子列、範例資料、`effect`、結論衝突的比對、Lifecycle 的 guard、邊界覆蓋、規格 mutation、JSON Schema、Gherkin、MCP 說明、Workbench、skill、兩個語系的文案；證出來的主張先用合法的輸入核對過才算；合成的條件求不出值時是檢查沒有完成；D498 (1)、D495 (1)）；1c 拆成三步，1c-1 `record` 完成（`bedrock/expression` 格式版本 7；D498 (3)），1c-2 裡面的清單完成：#317（`bedrock/expression` 格式版本 8；D508），1c-3a `onlyIf` 完成：#318（`bedrock/expression` 格式版本 9；D509），1c-3b 錨點 `shape` 完成：#319；1d `loosen` 完成：#320。
      - **組 2 清單的一筆**〔推得：D498 (2)〕（設計見 [logic-extension](../rfc/research/logic-extension.md) §3；修訂 D487 (2)、D466、D313，補充 D467 (3)、D312）。拆成四步，每一步自己帶格式、檢查、MCP 說明、Workbench、skill 和測試：
        - 2a 代號和巢狀：
          - 逐筆的運算（`sum`、`count`、`forall`、`exists`、`unionOver`、`intersectOver`）可以寫 `as` 取代號，欄位用 `of` 說讀的是哪一筆；沒有巢狀時照舊可以不寫。每一種都能放在別的裡面。
          - 清單每一筆裡面的清單可以逐筆讀：`list: { field, of }`。`loosen` 放寬過的裡面清單也讀得到。
          - 代號重複、不存在、巢狀時沒有寫清楚讀哪一筆是寫入拒絕（A 級）。
          - 例子太弱的檢查多一種改法：量詞互換。
          - 驗收：§17.1 的協作 59；自家規格 94「和它一樣的只有一筆」；清單裡的清單用巢狀量詞檢查。協作 59 寫錯成「只要有任何一位 code owner 核准」要找得到反例；限定大小做到每份清單 4 筆（§1.4）。沒有巢狀的既有規格，存的內容、digest 和證明的結果不變。
        - 2b 順序和相同：
          - `ordered: true` 的清單每一筆有位置（從 1 起算），`{ position: <代號> }` 讀它；沒有宣告順序卻讀位置是 B 級。
          - 清單和含清單的 `record` 可以比 `eq`：有順序的照順序，沒有順序的連筆數一起比（取代 D508 (2) 的暫時限制）。
          - 例子列內容相同、只差順序時列一筆資訊。
          - 驗收：同樣的一筆出現兩次和一次不相同，求值、抽樣和證明的結論一致。
        - 2c `collect` 和 `concat`，拆成三個 PR：2c-1 取第一筆（`first: true`、並列和一筆都沒有的提醒、例子太弱的三種改法）；2c-2 清單公式（`limit`、整份結果、拿清單公式當來源、用筆數寫的排名）；2c-3 `concat`（逐筆裡的清單見下面的後續）。
          - 公式的型別可以是清單；`where`、`orderBy`、`of`、`limit`、`first`。
          - 順序沒有定到底時求不出值；自動推出「會不會並列」「會不會一筆都沒有而型別又必填」（D 級）；用筆數寫的排名同樣提醒同分。
          - 例子太弱的檢查多三種改法：少一個排序、排序反向、拿掉 `where`。
          - 驗收：§17.1 的排程 55，Ann 和 Bo 並列時有提醒；寫錯成先比上次預約時間抓得到；取第一筆的限定大小做到 3 筆。
        - 2d 集合裝 `text`、`integer`、清單的識別值：
          - `set.of` 可以寫這幾種型別，證明換成只有識別欄位的清單。
          - 驗收：既有的 enum 集合結果不變；聯集、交集、差集、包含對新的元素型別的求值和證明一致。
        - 順序：2a → 2b → 2c；2d 在 2a 之後，可以和 2b、2c 對調。
        - 後續（2c-2、2c-3 沒有做，之後再排）：
          - 逐筆裡的清單：把沒有 `first` 的 `collect` 放在另一個逐筆的運算裡，每一筆各有一份、可以讀外面那一筆。評估過：`research/logic-extension.md` 的例子都用不到（巢狀的取第一筆已經可以讀外面那一筆），要改清單在證明裡的編號方式，風險最高，估計一般主張限定大小約 3 筆。延後到有規格需要時再做（D513）。
          - 逐筆讀兩層清單公式、又放在 `any` 裡的主張證得慢：最多 10 筆的例子量到約 12.6 秒（#326 的 review）。
          - list 名詞的 `definedBy` 指到清單公式：現在型別不同是 B 級，訊息教人直接讀公式。
          - `effect`、`followUp` 把整個 list 名詞設成清單公式，例如「存檔之後只剩這幾個版本」。現在只能用 `map` 改每一筆，或把結果寫成性質。
        - 後續（2a 的 review 找到，還沒做，另開 PR）：值很多時證明仍然很慢或用完記憶體，沒有巢狀時也有同一類。
          - 每一筆都帶著很長的線性式：每份 100 筆、兩層，引用 1,500 個值的集合的 `count`，約 13 秒用完 4 GB。線性式的項數要計入大小。
          - 讀 enum 欄位時會先建出每個值：三層、每份 40 筆、5,000 個值約 15 秒。要等到用得到才建。
          - 沒有順序的清單比相不相同，核對證明的工作量還沒有算進主張的預算：沒有 `maxItems` 時一個主張約 3 到 5 秒（2b 的 review 找到，有順序的已經算進去）。
          - 取第一筆的主張對、但預算內證不完時，一個主張約 10 到 20 秒：排序用到時間時，證明裡的數字很大，同樣的工作量比較慢（2c-1 量到）。錯的主張多半先抽樣就找到反例，1 到 3 秒。
          - 前三項都會改到沒有巢狀或沒有順序的定義證到哪裡，要先量既有規格的結論會不會變。
      - 狀態：組 0、組 1 完成（上面），組 2 進行中（2a 完成：#321，`bedrock/expression` 格式版本 10；2b 完成：#322，`bedrock/expression` 格式版本 11；2c-1 完成：#323，`bedrock/expression` 格式版本 12；有宣告順序的清單平手時照原本的順序選，D511，#325；2c-2 完成：#326，`bedrock/expression` 格式版本 13，`limit` 切在並列中間的規則是 D512；2c-3 的 `concat` 完成：#327，`bedrock/expression` 格式版本 14；2d 完成：#328，`bedrock/expression` 格式版本 15，寫法是 D514），組 3 進行中（3a 操作的 `returns` 完成：#330，寫法是 D515；3b 清單增減 `edit` 和整份換掉，包括回傳一整份算出來的清單：完成（#331，D518），`bedrock/expression` 格式版本 16。還沒有的：`record` 或清單的一筆裡面的清單怎麼算、每一筆裡面有清單或文字、整數、識別值的集合時的移除、新增、整份換掉。操作後的值合不合型別、ref 指不指得到在模型上檢查：完成，D519。操作的清單只換順序不算修改：完成（#332，D516）。外部系統決定的結果排除宣告為不可能的組合：完成，D517；3c 系統自己挑的值 `choices`、`choice`、`fresh`：完成，寫法和分級是 D524，還查不到的列在 [strictness.md](strictness.md)），其他組還沒開始。
  8. skill 和規格的改寫：skill 的寫法（集合、時間、文字、非功能需求 D471、操作）；`specdesk-spec` 裡受影響的章節開新的變更集改寫（79 條平台 Rule、token、13 章的跨章名詞、D262 的權限矩陣）。D463–D475 改到已轉移章節的內容也在這一步一起同步，清單見 [spec-migration-record.md](spec-migration-record.md) §4.7（D475 (9)）。
  - 不在這一項：D469、D470 和 API operation 的對應（D463 第 (5) 點）跟著第 2 階段的 UI、i18n 模組（[phase-2](phase-2.md) P2-06、P2-08–P2-10）和第 4 階段的 API 模組實作。
  - 排程：在 Issue #263–#269 之後（D473）。狀態：第 0 步完成：#288（分級統一：寫入只拒絕 A 級，B 級寫得進去、由 validate 擋 merge 和 G2；變更集 merge 和分支合併擋新造成的已知矛盾（`merge.new_contradiction`、`branch_merge.new_contradiction`），可以豁免；Workspace 設定 `handoff.blockingCoverageGaps`；FSM 沒用到的事件改成未完成；寫入回應的 assertion 用 guard 抽象的結論；已 merge 的變更集的豁免要 merge 的結果包含那次 merge；比對新已知矛盾用列 ID、預算用完的例子表不算新的、交接讀不到設定時照預設並提醒；Gherkin 匯出只因 A 級和例子列缺值拒絕；D472、D459、D482、D483）；第 1 步完成：#289（`bedrock/expression` 格式版本 3 加上 `duration`、`instant`、`text`、`set`；名詞、公式、試算、範例資料、JSON Schema、例子表和 MCP 收這四種，`set.of` 的檢查 `noun.set_of_*`，決策表只收原本的五種；36 個值的集合證明實測見 11 §2 的現況；D465、D466、D467、D484）；第 2 步完成：#290（名詞的 `definedBy` 寫名稱存 ID，指錯、種類不對、型別不完全相同是 B 級（`noun.defined_by_*`）；公式、Predicate 和決策表的輸入欄可以讀 `{ output }`；例子表把有 `definedBy` 的名詞當預期欄、拿算出來的值比，當輸入欄是 B 級，下游用算出來的值；經過名詞或決策表的循環是 `semantic.dependency_cycle`；Impact、交接展開和矛盾檢查的範圍沿 `definedBy`、`{ output }`、`set.of` 遞移；只看幾個資源的驗證沿 `definedBy` 讀；D468、D485）；第 3 步完成：#291（`bedrock/expression` 格式版本 4 加上 list 的 `identity`、`ref` 欄位、`forall`、`exists`、`count(list, where)`、`unionOver`、`intersectOver` 和沿 ref 讀的 `follow`，量詞不巢狀；ref 指錯是 B 級（`noun.ref_*`）；範例資料和例子列的識別值重複、ref 指不到是 B 級，例子列只對同一列給的目標檢查；Impact、交接展開和只看幾個資源的驗證沿 ref 遞移；證明在上限內到 proved，規模和沿 ref 讀最慢的情況見 11 §2 的現況；`identity` 指到型別不對的欄位是 B 級（`noun.identity_type`）；由 Predicate 算出的名詞可以在每一筆裡讀；Impact 沿 ref、`set.of` 列出被波及名詞的範例資料；D467、D487、D488）；第 4 步第一部分完成：#292（操作節點：`semantic/operations/<id>.json`、結果是帶 ID 的元素、`key` 進名稱空間、`code` 和結果 `key` 不重複是 A 級，MCP 寫名詞和結果的 `key`、讀回 `{ id, key }`；`events`、`creates` 只做結構檢查；錨在操作上的 `condition`、`permission`、`effect`、`invariant`，依種類定必填，組合不合是 A 級、操作和結果指錯是 B 級；`expression.effects`，改了 `changes` 沒列的名詞、寫了有 `definedBy` 的名詞是 B 級；`{ state, in }`，例子列先用狀態欄、再用 `eventPath` 的最後快照，condition、permission 讀自己操作觸發的 Lifecycle 狀態是 B 級；Impact 沿 `params`、`changes` 到操作、再到錨在它上面的 Rule；交接把操作當成定義展開，別的 Feature 錨在同一個操作上的 Rule 列參照；Workbench 的大綱附錄 C 和操作頁；MCP 說明、skill、兩個語系的文案；舊寫法的相容記在 spec-migration-record §4.8；D463、D489）；第 4 步第二部分完成：#295（#293 在獨立 review 完成前誤 merge，由 #294 撤回，#295 放回並修正 review 的問題；決策表的 `{ operation: true }` 欄存操作 ID、`{ outcome: true }` 輸出存結果 ID，MCP 寫和讀回 `key`，結果依那一列的操作解析；欄、輸出和錨點的組合不合是 A 級（有結果的輸出時 `condition`、`permission` 錨點不寫 `predicate`、`outcome`），結果不是那一列的操作的是 B 級、交接列為失效的關聯；結果的合成照 `outcomes` 的順序合成一張 `first` 的表，Predicate 和只有文字的錨點是各自獨立的欄（18 §2.1），沒有 Rule 給出、被前面蓋掉的失敗結果和好幾個 `success` 沒有決策表是未完成，兩條 Rule 給不同的失敗結果是資訊，預算用完是檢查沒有完成；`whenUnavailable` 引用的和 `source: "environment"` 的結果不算沒有給出、也不算被蓋掉；有 B 級 error 的表照存放的列算給出；交接展開的操作上的合成檢查照 D411、D423、D486 不列進 readiness；每份索引的每條 Rule 只編譯、分析一次；名詞也叫 `operation` 時照 D377 用 ID 寫；只看幾個資源的驗證寫到操作時讀錨在它上面的 Rule；試算的 `operation`；MCP 說明、skill、兩個語系的文案；D463、D489）；第 5 步完成：#296（受測的操作是 `when` 的 ref 片段指到的操作，最多一個，兩個以上是 B 級、`given`、`then` 指到操作是種類不對；預期欄 `{ outcome: true }`、`{ after: <名詞> }`，顯示名稱 `outcome`、`after.<名詞 key>`，結果存 ID、MCP 寫 key；沒有受測的操作卻寫了這兩種欄是 A 級；結果照 D463 (3) 合成，after 照 actual 的結果算：沒列在 `changes` 的不變、有 `effect` 的照 `effect`（list 逐項）、有 `definedBy` 的重算，沒有 `effect` 和外部決定的結果是 `example.model_unverifiable`，不符是 `example.mismatch`，`effect` 超出範圍是 `example.effect_out_of_range`；D455 的目標多 `outcome`、`effect`；錨在操作上的 invariant 照「`when` 是這個操作、算出的結果等於錨點的 `outcome`」算進測試依據，Predicate 用操作後的值求；決策表的操作欄的值是受測的操作，D380 照用；Impact、交接展開和只看幾個資源的驗證含受測的操作；18 §2.1 的假設改成「`eventPath` 上的值不變；受測的操作照 `effect` 改值」；Gherkin 匯出、MCP 說明、skill、兩個語系的文案；D464、D490）；第 6 步完成：#298（受測的操作觸發的事件在操作之前的快照判斷可不可用，同一份 Lifecycle 的好幾個事件依序判斷，不可用時整個結果換成 `outcomes` 順序最前面的 `whenUnavailable`、再換，循環和候選快照有的可用有的不可用時求不出；`whenUnavailable` 引用的結果不再是 `example.model_unverifiable`；操作後的快照跟著實際的結果走，after 讀它、錨在它上面的 invariant 用操作後的值；`creates` 從初始狀態開始，condition、permission 讀它的狀態是 `anchor.operation_reads_created_state`，測建立操作的列寫它的狀態欄或 `eventPath` 是 `example.created_lifecycle_state`；事件在可達快照不可用又沒有 `whenUnavailable` 是 `operation.event_unavailable_unhandled`，預算用完是 `operation.event_check_incomplete`；錨在被觸發的事件上是 `anchor.event_triggered_by_operation`；條件事件的 condition Rule 算觸發它的操作上的 Rule；被觸發的事件都套用由操作的合成推出的 guard，`params` 投影掉，guard 讀的值會被操作改是 `lifecycle.guard_value_changed_by_operation`；`eventPath` 經過被觸發的事件照推出的 guard 檢查；Impact、豁免範圍、交接的 `lifecycles[].anchors` 和只看幾個資源的驗證接上；MCP 說明、skill、兩個語系的文案；D463、D493、D494）；第 7 步完成：#299（結論衝突的比對：前提是合成實際選到結果的情況，觸發事件的結果要事件依序都可用、`whenUnavailable` 換到的結果只併上事件不可用的快照、只有文字的錨點投影掉、讀到的決策表輸出照表算、讀到的 Lifecycle 狀態只取可達的；同一個結果的兩個 `effect` 每一對直接比，不一致是 `effect.conflict`，`effect` 之後違反同一個結果的 invariant 是 `anchor.effect_breaks_invariant`，照 D361 先證明再抽樣，沒有完成、前提永遠不成立各有診斷；list 名詞以欄位為單位，例子列的 after 和 `example.effect_conflict` 一起改；合成只有一部分求不出（換結果遇到循環或沒有 `whenUnavailable`、好幾個 `success` 沒有表決定）時，確定的部分照樣查，沒有反例才是檢查沒有完成，由決策表輸出算出的名詞照那個輸出算，讀到的表、給結果的表有缺口或互相矛盾的輸入也是求不出（照例子列的合成規則），換結果和例子列共用同一份規則；invariant 讀到不可驗的名詞、結果改的 Lifecycle 狀態、不一致的名詞、讀這個結果改的值的決策表輸出時不證；覆蓋的層級升到證明或抽樣通過，反例和不一致的名詞讓錨點不算依據；預算用完的位置不算新造成的矛盾，新造成的矛盾照結果 ID 和錨點的身分比；豁免範圍、Impact、交接展開的操作和只看幾個資源的驗證接上；MCP 說明、skill、兩個語系的文案；D464、D495）；第 8 步做了一半：skill 改寫完成（2026-12-25；`choices`、`fresh` 的寫法等補格式組 3 剩下的部分併入再補），`specdesk-spec` 的改寫還沒開始，在長期實例上做（D522）。不屬於第 1 階段的工作項目。

## 架構審查的影響

2026-12-03 的架構審查之後，owner 決定 D260–D270。對第 1 階段工作項目的影響（D270）：

| 類別 | 工作項目 | 處理 |
| --- | --- | --- |
| 進行中 | P1-05、P1-09、P1-18 | 照原本的範圍完成 |
| 不受影響 | P1-10、P1-11、P1-12、P1-14、P1-22、P1-23 | 繼續 |
| 要納入修訂後的規則才開始 | P1-15、P1-16、P1-19、P1-25、P1-26、P1-29 | 範圍納入 D261–D266，上表的工作項目已經改寫 |
| 新增 | P1-33 | 跨模型的 guard 檢查（D263） |
| 已 merge，只改說法 | P1-20、P1-21 | P1-20 的依據加上 D262，缺口只回報可達的組合移到 P1-33；P1-21 的「經過檢查」改稱檢查標示，顯示由 P1-26 照 D265 處理；兩者都不需要新的程式 |

- RFC 還沒寫、實作前要先補的細節：P1-15 的「人接受的其他依據」怎麼記錄、領域定義的標示怎麼寫（D264、D267）；P1-25 的必要和探索性 assertion 標示存在哪裡（D265）；D265「未完成」的定義，以及既有的診斷（`define()` warning、整合層 lint、決策表的缺口和到不了的規則、`eventPath` 重放失敗、跨模型 guard 檢查的結果等）各屬於四種的哪一種（11 §7.4 標成〔待討論〕），這是 P1-16、P1-19、P1-25 的前提。照 AGENTS.md，遇到時停下來提出 RFC 的修改。
- **結束條件**：驗收的項目不變；結束條件 3 的兩點改了說法：空的狀態機的 lint 訊息照 D260，專案狀態 × 操作表以決策表為權威（D262）。dogfood 期間的統計和對照試驗（D268、D270，26 §3）不是結束條件；統計怎麼收集（例如寫入被拒絕的原因要不要由服務記錄）RFC 還沒寫，要用到時先補 RFC。

## 已決定的問題

owner 在 2026-12-03 決定：

| 問題 | 決定 |
| --- | --- |
| 結束條件要不要等 merifold 0.2.0 | 等；0.2.0 晚到時先完成其他項目，並開始重寫不用 Lifecycle 的規格（D240）。0.2.0 已在 2026-12-03 發布 |
| Lifecycle 和決策表的診斷擋不擋 merge、G2 | 寫入和 merge 時都只是診斷，交接範圍內列進 `readiness.advisory`；`define()` 的 error 擋寫入；目標不存在照 D110（D241）。架構審查後由 D265 修訂，見下方 |
| G2 的測試依據覆蓋要不要承認模型衍生的路徑 | 承認，只限錨定在轉換上的 permission、invariant Rule，顯示成「衍生」；condition、data Rule 仍然要有 Scenario 或測試案例；預設不阻擋（D242，D95 的例外）。架構審查後由 D264 修訂，見下方 |
| Lifecycle 的撰寫格式 | 第 1 階段直接寫 merifold 的合成加外殼；guard 寫法等重寫完 specdesk 自己的規格再考慮（D243） |
| Rule、Clause 之間文字引用的寫法和 Impact | `{{ref:<內部 ID>}}`；Impact 暫時照 D147（D243） |
| Lifecycle 的 Impact 範圍 | 不縮小，行為差異只是附加資訊（D243） |
| 次數、重試、時間 | 一律用具名事件，寫進 skill（D243；2026-12-15 由 D416、D417 修訂：次數會影響之後能發生什麼、上限是固定的小數字時，可以寫成計數器 member，時間照舊） |
| 「狀態 × 操作」表要不要每格都有答案 | 不要求，沒有答案的格子是診斷（D241） |
| Lifecycle 的分類 | `semantic`，不新增分類 ID（D243） |
| 試作找到的第 0 階段候選缺口 | 重寫 specdesk 自己的規格之前處理，見 P1-32（D243）；專案狀態表在 D236 之後還沒有答案的是 6 格（D243 原本寫 18 格，已更正） |
| 11 §2「刻意排除的範圍」裡的「生命週期」 | 指節點本身的狀態，11 §2 已寫明（D243） |
| merge 第 1 步的 fetch 因為認證以外的原因失敗 | 這次 merge 停止，變更集不變，由人重試；已經有結果不明的紀錄時回應結果不明（D244） |
| 已放棄、merge 結果不明的變更集 | Workbench 的清單和詳細頁標出來（D245）；紀錄保留到有結論為止（〔推得：D183、D219〕） |
| 認證失效時的存取調整 | 增加和縮減存取照常開放（D246） |
| 內嵌 Rule、Clause 的粒度 | Impact、D149、D152、Review 錨點、交接的 pin 都以節點為單位，`pinned.resources` 另外記節點的 digest（D247） |
| 錨定在狀態上的 invariant Rule 算不算衍生 | 算，那個狀態出現在衍生路徑上時（D248，修訂 D242）。架構審查後由 D264 修訂，見下方 |
| 只改 Asset 的變更集和 Asset 的大小 | Asset 的檔案需要 0 位核准，merge 仍然要權限；單檔大小上限是平台設定；第一版不用 Git LFS（D249） |
| 其餘的草案 | 照建議確認（D250）；數量不固定的主體在重寫 specdesk 自己的規格時決定，認證失效和封存時的正式交付在第 6 階段決定 |

架構審查之後，owner 在 2026-12-03 決定：

| 問題 | 決定 |
| --- | --- |
| Contract 的使用時機有三處互相衝突的說法 | 只用在 OpenAPI 表達不了的外部契約，或同時適用於多個 Feature 的義務（`constrains`），其他寫成 Rule；拿掉「獨立治理」；空的狀態機的 lint 改成「改寫成 Rule（或決策表）」；Rule 和 Clause 要不要合併，dogfood 之後、第 6 階段發佈之前決定（D260） |
| statement 和結構化內容不一致時以誰為準 | 結構化內容是權威，statement 是摘要，不一致是 review finding，交接寫明；錨點的種類只描述用途，不再決定覆蓋；invariant 錨點和 assertion 的連結 dogfood 之後決定（D261） |
| 權限類的「狀態 × 操作」表 | 可以寫成決策表，這時決策表是權威，順序仍然以 Lifecycle 為準；MCP 巨集操作 dogfood 之後評估；專用撰寫格式列入 backlog；skill 附上不該用 Lifecycle 的反例（D262，修訂 D235） |
| Lifecycle 分析的假設和跨模型檢查 | 交接的每一項分析結果附上固定的假設說明；新增跨模型的 guard 檢查（P1-33）；不做 data-aware 的 model checking（D263） |
| 測試依據覆蓋 | 每條 Rule、Clause 至少有一個被接受的驗證依據，回報種類；permission Rule 不再算「衍生」（D264，修訂 D242、D248） |
| readiness 的診斷 | 分成未完成、檢查沒有完成、已知矛盾、覆蓋缺口；已知矛盾擋 G2、不擋 merge，可以用綁定節點 digest 的 Decision 豁免（2026-12-18 D472 之後新造成的已知矛盾也擋 merge）；只有必要 assertion 的 FAIL 算矛盾；標示寫出實際檢查了什麼；證據帶種類、主張和假設（D265，修訂 D241） |
| P1-29 的 skill 內容 | 分成撰寫方法和審查準則兩份文件，dogfood 期間修訂（D266） |
| 領域定義和非功能需求 | dogfood 期間用集中在一個 Feature 的定義類 Rule 加上最小的標示；非功能需求的驗證依據是「其他、人接受」；專用的定義資源 dogfood 之後決定（D267） |
| 要不要比較 specdesk 和結構化 Markdown | dogfood 期間跑一次兩組的小規模對照試驗，結果決定發佈前要不要做完整的三組研究（D268） |
| 規格撰寫只用 MCP（D9） | 第一版維持；所有寫入經過服務是必要條件，只用 MCP 是範圍選擇；透過 HTTP 開放批次寫入 dogfood 之後評估（D269） |
| 資源模型和第 1 階段計畫 | 暫時維持資源模型，dogfood 期間收集統計後重新評估；工作項目的處理見「架構審查的影響」（D270） |
| 只改節點的 `derivedFrom` 算不算影響 | 不算，和只改 `notes`、只改順序一樣；檔案改了，變更集照分類需要核准（D271） |
| `{{ref}}` 在哪裡換成顯示文字 | 只在讀取單一節點和 Workbench；大綱和搜尋回傳原始的 statement（D272） |
| `{{ref}}` 的跳脫和打錯的標記 | 緊接在 `{{ref:` 前面的反斜線照奇偶判斷跳脫；大小寫不同、有空白、全形符號、零寬字元的近似標記在寫入時拒絕（D273） |
| 兩份 Lifecycle 有同名事件時的 guard | 寫那個事件名稱的 `guards[].event` 在寫入時拒絕，作者改名或拆開 Rule；guard 格式不變（D274） |
| 影響確認串的「上游又被修改」 | 和 Impact 用同一個判斷，只改順序或 `derivedFrom` 不重開（D275） |
