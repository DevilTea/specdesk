# 第 1 階段：語意規格和共用機制

[← RFC 索引](../rfc/README.md)

- 狀態：**草稿，等 owner 確認**（2026-12-03 起草）。計畫裡的待決問題已經決定（D240–D243）；整份計畫和相關章節其餘的草案還沒確認。目前授權的仍然是第 0 階段（見 AGENTS.md），確認之前不開工。
- 範圍：[26](../rfc/cross-cutting/26-packaging-migration.md) §2 第 1 階段那一列（D111、D113、D233），加上 D231–D235：選用的 Lifecycle 資源、模型管順序 Rule 管條件、merifold 和 specdesk 的分工、決策表；以及 D240–D243 的決定。
- 開工前先確認草案（26 §2）：這份計畫依賴的 RFC 草案在 [11](../rfc/domains/11-semantic-spec.md) §2、§6、§7、§8，[21](../rfc/cross-cutting/21-relations.md) §2、§5，[18](../rfc/domains/18-handoff.md) §2.1，[20](../rfc/cross-cutting/20-storage-identity.md) §2、§3，[24](../rfc/cross-cutting/24-mcp-skills.md) §1。
- 每個工作項目的依據以 RFC 為準；實作時發現 RFC 沒寫或互相矛盾的地方，停下來提出 RFC 的修改，不自己發明規則。

## 結束條件

26 §2 的結束條件是「spec-tool 的功能都有了，specdesk 可以管理自己的規格，開始重新撰寫 specdesk 自己的語意規格（§3）」。D233 另外要求重寫時就能用 Lifecycle。結束條件等 merifold 0.2.0 發布；0.2.0 晚到時，先完成其他工作項目，並開始重寫 specdesk 自己不用 Lifecycle 的規格（D240）。拆成以下可以執行的驗收，SQLite 和 PostgreSQL 兩邊都要跑，`pnpm check` 通過：

1. **spec-tool 的功能都有了**（D113）：
   - spec-tool v1 的每個單元測試都有對應：搬過來的回歸測試，或標明「不適用」並寫出 D153 的理由（例如全域 revision、根目錄鎖檔、不保證 crash-atomic 的寫入）。對照表放在測試旁邊，搬過來的測試全部通過。
   - 功能清單逐項有測試：六種節點、三種關係和允許的目標種類、工具配發的 UUIDv7、Gherkin 的步驟順序限制、結構驗證、spec-tool 錯誤碼在 specdesk 的對應診斷、Gherkin 匯出。
2. **specdesk 可以管理自己的規格**（26 §3）：用暫時的 `SPECDESK_HOME` 和暫時的 repo，跑完下面這條演練，MCP 的部分用 Agent token，人的部分在 Workbench（瀏覽器測試）：
   1. 建立主題，用只含主題的變更集 merge（D143、D144）。
   2. 開變更集，一次批次寫入 Story、Feature 和它的 Rule、Scenario、Contract 和 Clause，加上一份 Lifecycle、錨點、一張決策表；`validate` 沒有錯誤。
   3. 人開阻擋性留言串，Agent 修改後標成 `ready`，人 resolve 並記錄 Decision；核准、merge、push。
   4. 第二個變更集修改被 Scenario 引用的 Rule：Impact 列出那個 Scenario；開影響確認串之前 merge 被擋，確認之後可以 merge。
   5. 等待時間過後（測試注入時鐘），歸檔落在歸檔分支。
   6. 對長期分支產生 Feature 的 Implementation Context：`pinned` 有 commit、`items` 分頁、`decisions` 讀得到已歸檔的 Decision、`lifecycles` 和 `readiness` 有內容。
   7. Gherkin 匯出能被標準的 Gherkin parser 解析。
3. **Lifecycle 和決策表能用在重寫 specdesk 的規格**（D231–D235）：試作的資料當作 fixture，結果和試作的紀錄一致：
   - 變更集的 Lifecycle（試作 slice A）和它的 Rule：`define()` 有效，錨點沒有解析不到的，每個條件事件都有 condition Rule。
   - D218、D219 之前的兩個變體：分別出現 dead end 的 warning，以及「只用使用者事件走不到 final」的 `merge=unknown`。
   - 空的狀態機被 lint 標出來。
   - git 失敗分類表拿掉 D237 的規則時，檢查器找出 push 的 `staleLease`、`refLocked` 兩個缺口；專案狀態 × 操作表找出的沒答案組合和試作一致。
   - merifold 0.2.0 發布之後：依事件效果的覆蓋對 slice A 產生 52 個案例；改一個狀態名稱，模型、錨點、決策表條件、`eventPath` 在同一個交易裡一起更新。

## 起點

以 main `c0e4a90d`（2026-12-03）為準：

| 區域 | 現況 | 第 1 階段 |
| --- | --- | --- |
| 儲存引擎 `src/persistence/` | revision CAS、交易日誌、軟刪除、schemaVersion 1；只登記了 Workspace manifest 一種資源 | 登記語意節點、Lifecycle、主題、範例資料、Asset 的集合；跨資源的批次寫入走既有的交易日誌 |
| 分類對應 `src/platform/change-sets/categories.ts` | 只有 `workspace` → `config`；對不到分類的資源一律拒絕寫入 | 新資源各自登記：語意節點和 Lifecycle → `semantic`、主題 → `topic`、範例資料 → `fixture`；Asset 照 D154 另外處理 |
| 變更集、核准、merge `src/platform/change-sets/`、`src/platform/git/` | 完整；合併前限制裡「阻擋性留言串」「影響確認」兩列視為通過（D187） | 兩列改成實際檢查；「merge 之後的結果通過全部驗證」加上語意圖和引用的檢查 |
| 資料庫 `src/platform/database/` | 帳號、專案、職責、token、變更集、核准、操作紀錄 | 新增留言串、訊息、mention、收件匣、影響確認的資料表；衍生索引放資料庫或記憶體由實作決定（D72：可重建） |
| MCP `src/mcp/tools.ts` | 16 個工具：身分、變更集、Workspace 設定 | 加上語意節點、Lifecycle、主題、範例資料、Asset、Review、Impact、交接、`validate` |
| Workbench `app/` | 平台管理、專案、成員、職責、token、分支、變更集清單和詳細頁（核准、merge、衝突、差異） | 語意規格的三種畫面、Lifecycle 和決策表的檢視、主題、範例資料、Asset、留言串、收件匣；變更集頁加上 Impact 和影響確認 |
| 語意模型、Review、交接、Asset 的程式碼 | 版控裡沒有；uiux 的 Review、Handoff、Asset 在 `.reference/`（D188） | 照 RFC 重寫，需要時參考快照 |
| spec-tool | 不在 `.reference/`；原始碼在 deviltea-labs `packages/spec-tool`（基準 c153b6b），15 個單元測試檔約 3,650 行 | 搬模型層的測試當回歸基準（D113）；鎖、日誌、staging 相關的不搬（D153） |
| merifold | 不是相依套件；0.1.0 已發布，試作用的就是它；0.2.0 還沒發布（deviltea-labs#112） | 先用 0.1.0 做資源、驗證、錨點和整合層檢查；改名、新增 member 的比較、依事件效果的覆蓋等 0.2.0 |
| 試作的資料和原型 | `docs/research/2026-12-02-spikes/` 的 `spike-lifecycle/`、`spike-rules/`（模型、Rule、決策表、`lib/*.mjs`） | 模型和表格整理成測試 fixture；`lib/` 只當參考，照 RFC 重寫 |
| 測試 | 約 90 個測試檔，涵蓋第 0 階段 | 每個工作項目附上自己的測試；P1-31 加上端到端驗收 |

## 工作項目

「merifold 0.2.0」表示要等 merifold 0.2.0 發布才能完成，標「部分」的可以先做其餘部分。

| 編號 | 工作 | 依據 | 驗收 | 依賴 |
| --- | --- | --- | --- | --- |
| P1-01 | **語意節點的儲存和驗證**：Story、Feature（內嵌 Rule）、Contract（內嵌 Clause）、Scenario 的 JSON schema 和集合；Gherkin 步驟用不帶語言的關鍵字；`motivates`、`demonstrates`、`constrains` 的目標種類；`notes`；「不需要 UI」欄位；分類登記成 `semantic` | D59、D66、D69、D84、D153、D165、11 §2–§4、20 §2 | 不合法的步驟順序、關係目標種類、重複關係都回傳診斷；寫入照 revision CAS；寫到語意節點的變更集算 `semantic` 分類 | 第 0 階段 |
| P1-02 | **spec-tool 回歸基準**：搬 spec-tool v1 模型層的單元測試和 fixture，改寫成打 specdesk 的寫入和讀取介面；建立逐案對照表 | D113、D153 | 結束條件 1 | P1-01（可以和 P1-01 同時開始，先寫對照表） |
| P1-03 | **批次寫入工具和聚焦的讀取工具**：一次呼叫一組操作（建立 Feature 連同 Rule、搬移 Rule、調整關聯），同一個交易；讀單一節點、大綱、搜尋；MCP 和 HTTP 共用；衝突中的資源要帶目標版本的 `expectedRevision` | D67、D54、D122、D223、D230、24 §1 | 一批操作中任一個失敗，整批都沒有寫入；崩潰後依交易日誌復原；沒有 `semantic.write` 的 token 看不到寫入工具 | P1-01 |
| P1-04 | **衍生索引和引用驗證**：關聯和結構性引用的反向索引（可重建）；目標存在、種類、重複的檢查；目標不存在擋 merge，已軟刪除只警告；接進合併前限制和 `validate` | D95、D110、D58、D72、21 §2–§4、22 §3 | 引用不存在的目標時 merge 被擋、寫入照樣成功；指向已軟刪除資源只出現警告；刪掉索引後重建的結果相同 | P1-01 |
| P1-05 | **Rule、Clause 之間的文字引用**（必做 1）：statement 裡的引用標記解析成結構性引用，進衍生索引、Impact 和失效檢查；讀取時換成 title | D95、D110、D147、D243、21 §2 | 引用到不存在的 Rule 時 merge 被擋；被引用的 Rule 改了，引用它的 Rule 出現在 Impact 裡 | P1-04 |
| P1-06 | **Gherkin 的最小匯出**（必做 3）：API 依 Feature 或 Contract 匯出手寫 Scenario、兩種 tag、選關鍵字語言 | D59、D66、11 §2（草案） | 匯出結果能被標準的 Gherkin parser 解析；步驟順序不合法的 Scenario 不匯出並列出診斷；關鍵字語言可以切換 | P1-01 |
| P1-07 | **Asset**：上傳、替換、軟刪除；有任何一個內容分類的撰寫權限就能寫；列出沒有引用的 Asset；替換後引用方算受影響 | D31、D115、D154、20 §8 | 只有 `topic.write` 的 token 也能上傳；替換後同一個 ID 的內容更新；沒有引用的 Asset 出現在清單裡 | 第 0 階段（可以立刻開始） |
| P1-08 | **範例資料**：具名 JSON 資料集、軟刪除、Scenario 引用（結構性引用）；分類 `fixture`；schema 驗證留到第 4 階段 | D91、D114、19 §4 | Scenario 引用已軟刪除的範例資料時出現警告；範例資料不屬於任何 Partition | P1-04 |
| P1-09 | **主題**：標題、想法簡述、user story 草稿、參考資料（Asset）；進行中、已封存；語意節點用 `derivedFrom` 指向主題；分類 `topic` | D63、D64、D65、D143、D144、10 §2–§4 | 只含主題的變更集預設不需要核准就能 merge；主題不算受影響（D147） | P1-04、P1-07 |
| P1-10 | **Review 留言串**：四種狀態、錨點（`node`、`topicId`、`changeSetId`、`resourceId`）、每則訊息記錄看到的版本、阻擋性、定案權限的判斷、發起人 resolve 自己的留言串；合併前限制的「阻擋性留言串」一列改成實際檢查 | D32、D73、D77、D122、D125、D126、D153、D155、D167、27 §2–§3 | Agent 只能標成 `ready`；人開的阻擋性留言串在 `open`、`ready` 時都擋 merge；長期分支內容上的留言串不擋 merge | 第 0 階段、P1-01 |
| P1-11 | **歸檔和 Decision**：resolve 時記錄 Decision；等待時間內可以修改或撤回；系統歸檔變更集定期 merge 到歸檔分支，只新增歸檔路徑下的檔案，trailer `Specdesk-Kind: archive`；讀取時合併資料庫和歸檔分支 | D73–D76、D99、D128、27 §4 | 違反任一條件的歸檔退回一般流程；同一批超過上限時拆成多個 commit；歸檔後只能用新的紀錄標記刪除 | P1-10 |
| P1-12 | **mention 和收件匣**：mention 成員或職責、收件匣和未讀數量 | D150、27 §5 | mention 職責時，擁有它的每個成員都收到；已讀後未讀數量減少 | P1-10 |
| P1-13 | **Impact 和語意 diff**：從衍生索引計算受影響的一方（`governedBy` 兩個方向、`derivedFrom` 不算、只改 `notes` 不算）；`get_impact`、`get_changes`；變更集頁隨時可以查 | D95、D147、D165、21 §5 | 改 Rule 時，`demonstrates` 它的 Scenario 受影響；只改 `notes` 時沒有受影響的資源；主題不出現在受影響清單裡 | P1-04 |
| P1-14 | **影響確認串**：每個受影響分類一串、自動 mention 定案職責、兩種結果由系統判斷、不能 dismiss、再寫入時開新的一串；合併前限制的「影響確認」一列改成實際檢查 | D148、D149、D151、D152、27 §3.1、22 §3 | 結束條件 2 的第 4 步；確認後上游再被修改，自動開新的一串，舊確認標示「已被之後的修改取代」；某個受影響分類沒有人有定案權限時擋 merge | P1-10、P1-12、P1-13 |
| P1-15 | **覆蓋計算：「有宣告」和「經過檢查」**（必做 2）：追溯矩陣和 G2 共用同一份計算；測試依據覆蓋的阻擋設定預設關閉 | D84、D90、D142、D242、11 §6（草案） | 只有關聯、沒有機械檢查的格子標成「有宣告」；Lifecycle、決策表的檢查通過後同一格加上「經過檢查」；錨定在轉換上的 permission、invariant Rule 可以由衍生路徑算進測試依據覆蓋，顯示成「衍生」，condition、data Rule 不行；預設設定下測試依據覆蓋不足不擋 G2 | P1-04；「經過檢查」的來源要 P1-18、P1-20、P1-21 |
| P1-16 | **交接的核心、G2 框架、`readiness`**：語意節點和 Lifecycle 範圍的 Implementation Context（展開規則第 0、1 步、動機 Story 的摘要）、`pinned`、分頁、`decisions[]`、`fixtures[]`、`unresolved`；G2 的核心檢查項目；交付動作的閘門（第 6 階段的 `prepare_work_items` 接上） | D78、D84、D93、D110、D126、D156、18 §2、01 §3 | 從變更集產生的交接標明「未核准」；範圍內有開著的阻擋性留言串時 `readiness.blocking` 不是空的；`pinned` 的 revision 不一致時標為過期 | P1-04、P1-08、P1-11、P1-15 |
| P1-17 | **Lifecycle 資源**：`semantic/lifecycles/<id>.json`，merifold Config 加外殼（主體、事件的 title 和發動者和是否條件事件、狀態的敘述和是否過渡步驟、折疊設定）；`define()` 的 error 擋寫入；批次寫入和讀取工具支援 Lifecycle；加上 merifold 0.1.0 相依 | D231、D232、D234、D241、D243、11 §7.1–§7.2（草案） | `define()` 無效的模型寫不進去；warning 和 assertion 結果出現在診斷裡；名稱不是英文識別名稱時拒絕 | P1-03 |
| P1-18 | **錨點和 condition Rule**：Rule、Clause 的 `anchors`，四種種類；兩層的目標解析；進衍生索引和 Impact；條件事件沒有 condition Rule 時產生診斷 | D95、D110、D231、D232、11 §7.3、21 §2（草案） | Lifecycle 存在但事件名稱不存在時算「目標不存在」，擋 merge；改 Lifecycle 時錨定它的 Rule 出現在 Impact 裡 | P1-04、P1-17 |
| P1-19 | **整合層的檢查和檢視**：空的狀態機、過渡步驟只有一種結果、只用使用者無條件事件到不了 final、事件和狀態缺用語；折疊檢視和非決定性；每個 member 的狀態圖、可用事件表 | D234、D241、11 §7.4–§7.5（草案） | 結束條件 3 的前三點（slice A 和兩個變體、空的狀態機） | P1-17 |
| P1-20 | **決策表**：Rule、Clause 的選用內文；檢查器（完整性、宣告不可能的組合、矛盾和重疊、到不了和不會生效的規則、domain 錯誤）；條件引用 Lifecycle 的 member；condition Rule 的 `guards[]` 和「發生、不發生都有規則產生」的檢查 | D232、D235、D241、11 §8（草案） | 結束條件 3 的決策表兩點；引用不存在的 Lifecycle 狀態時報錯；三種 hit policy 各有測試 | P1-01；和 Lifecycle 的連結要 P1-18 |
| P1-21 | **手寫 Scenario 的 `eventPath` 和重放**：Scenario 選填事件序列，在模型上重放，走不通時產生診斷；重放成功算「經過檢查」 | D231、11 §7.5（草案） | 改模型讓某條 `eventPath` 走不通時，那個 Scenario 出現診斷 | P1-17 |
| P1-22 | **從模型衍生 Gherkin 和測試路徑**：依事件效果的覆蓋、用事件和狀態的用語產生步驟；不儲存；匯出和讀取工具提供 | D231、D234、11 §7.5（草案） | 結束條件 3 的 52 個案例；衍生的 Scenario 能被標準的 Gherkin parser 解析，tag 帶 Lifecycle 和事件 | P1-06、P1-17、**merifold 0.2.0** |
| P1-23 | **Lifecycle 的原子改名**：member、狀態、事件名稱；同一個交易更新外殼、錨點、決策表條件、`eventPath` | D57、D234、11 §7.6、20 §3（草案） | 結束條件 3 的改名；改名中途崩潰時依交易日誌復原，不留下一半的引用 | P1-18、P1-20、P1-21、**merifold 0.2.0** |
| P1-24 | **Lifecycle 在 Impact 裡的行為差異**：`compareBehavior` 的結果附在 Impact 和影響確認串上 | D147、D234、D243、21 §5（草案） | 只改事件 title 時行為差異是「相同」；刪掉一個轉換時列出見證路徑和落在上面的錨點 | P1-14、P1-18；新增 member 的情況要 **merifold 0.2.0**（部分） |
| P1-25 | **交接的 Lifecycle 內容**：`lifecycles[]`（digest、可用事件表、錨點、衍生路徑、assertion、診斷）；Lifecycle 當交接範圍；`readiness` 的 Lifecycle 項目 | D84、D156、D231、D241、D242、18 §2.1（草案） | Feature 範圍的交接包含它的 Rule 錨定的 Lifecycle；digest 列進 `pinned` | P1-16、P1-19；`derivedPaths` 要 P1-22（部分） |
| P1-26 | **語意規格的 Workbench 畫面**：大綱樹、追溯矩陣（「有宣告」和「經過檢查」分開）、局部關聯圖；Lifecycle 的狀態圖、折疊圖、可用事件表；決策表和檢查結果 | D142、D116、11 §6 | 瀏覽器測試：從大綱樹打開 Rule，看到它的錨點和決策表；矩陣能用 Feature 篩選；沒啟用的模組不顯示欄位 | P1-15、P1-19、P1-20 |
| P1-27 | **協作的 Workbench 畫面**：主題、範例資料、Asset；留言串（狀態、阻擋性、Decision）；收件匣；變更集頁的 Impact、影響確認（兩組清單）、`readiness` | D116、D142、D148、D150、D151 | 結束條件 2 裡人的步驟都在 Workbench 完成 | P1-09 至 P1-14、P1-16 |
| P1-28 | **權限的內容分類**：新資源的分類對應、依權限列出 MCP 工具、Asset 的撰寫規則、各種錨點的定案權限 | D122、D130、D154、D167 | 每個分類 × 撰寫、核准、定案的權限矩陣測試；沒有分類權限的 token 看不到也呼叫不了對應的寫入工具 | 各資源的工作項目 |
| P1-29 | **MCP 工具清單和 skill 內容**：第 1 階段的工具依 24 §1 分組；skill（英文）涵蓋語意規格撰寫、Lifecycle 和決策表的寫法、何時不用 Lifecycle、先查 Impact、主題和留言串的用法；發佈留到第 6 階段 | D19、D46、D67、D147、D144、24 §1–§2 | skill 提到的工具名稱都存在（測試檢查）；沒啟用的模組不列出工具 | P1-03 至 P1-25 |
| P1-30 | **D239 的確認測試**：個人 token 政策改成禁止後，token 選定的權限立即失效；改回允許後照常生效 | D239、D199 | 測試涵蓋禁止 → 允許兩個方向，和調低最長效期時撤銷（D199）的對照 | 無（屬於第 0 階段的追認，可以立刻做） |
| P1-31 | **端到端驗收**：結束條件 1–3，SQLite 和 PostgreSQL 兩邊 | 結束條件、D240 | 全部情境在 CI 通過 | 全部 |
| P1-32 | **第 0 階段的候選缺口**：試作找到的三處先提出 RFC 修改，由 owner 確認、記進 decisions.md，行為有變時再改程式和測試：merge 第 1 步的 fetch 因為非認證的原因失敗時，這次 merge 的結果；D219 之後「已放棄」不再是終點，和 D132「開啟 → 已 merge／已放棄」的寫法不一致；專案狀態表在 D236 之後還沒有答案的 18 格 | D243、D132、D219、D236、23 §5、29 §8 | 三處都有 owner 確認的決定；有行為變更的部分附上回歸測試；重寫 specdesk 自己的規格之前完成 | 無（RFC 修改可以立刻提出；程式修改依決定的內容） |

- **可以立刻開始**（owner 授權第 1 階段之後）：P1-01、P1-02、P1-07；P1-30 屬於第 0 階段的追認，授權範圍內現在就能做；P1-32 的 RFC 修改現在就能提出。P1-20 的檢查器是純函式，P1-01 有 schema 之後就能開始。
- **關鍵路徑**：P1-01 → P1-03 → P1-04 → P1-13 → P1-14 → P1-16 → P1-31。P1-10、P1-12 要在 P1-14 之前完成，可以和 P1-04 並行。
- **Lifecycle 這條線**：P1-17 → P1-18 → P1-21 → P1-22 → P1-25。P1-22、P1-23 要等 merifold 0.2.0；0.2.0 比其他項目晚到時，這條線就成為關鍵路徑。
- **依 merifold 0.2.0 的項目**：P1-22、P1-23 全部；P1-24、P1-25 的一部分。結束條件等 0.2.0（D240）。其餘 Lifecycle 項目用 0.1.0 的公開 API 就能完成（試作已經驗證）。
- P1-04 之後，Review（P1-10 至 P1-12）、Impact（P1-13）、資源（P1-07 至 P1-09）、Lifecycle（P1-17 起）四條線可以並行。
- 每個工作項目可以再拆成多個 PR；PR 說明引用工作項目編號和 D 編號。

## 已決定的問題

計畫起草時的待決問題，owner 在 2026-12-03 決定（D240–D243）：

| 問題 | 決定 |
| --- | --- |
| 結束條件要不要等 merifold 0.2.0 | 等；0.2.0 晚到時先完成其他項目，並開始重寫不用 Lifecycle 的規格（D240） |
| Lifecycle 和決策表的診斷擋不擋 merge、G2 | 寫入和 merge 時都只是診斷，交接範圍內列進 `readiness.advisory`；`define()` 的 error 擋寫入；目標不存在照 D110（D241） |
| G2 的測試依據覆蓋要不要承認模型衍生的路徑 | 承認，只限錨定在轉換上的 permission、invariant Rule，顯示成「衍生」；condition、data Rule 仍然要有 Scenario 或測試案例；預設不阻擋（D242，D95 的例外） |
| Lifecycle 的撰寫格式 | 第 1 階段直接寫 merifold 的合成加外殼；guard 寫法等重寫完 specdesk 自己的規格再考慮（D243） |
| Rule、Clause 之間文字引用的寫法和 Impact | `{{ref:<內部 ID>}}`；Impact 暫時照 D147（D243） |
| Lifecycle 的 Impact 範圍 | 不縮小，行為差異只是附加資訊（D243） |
| 次數、重試、時間 | 一律用具名事件，寫進 skill（D243） |
| 「狀態 × 操作」表要不要每格都有答案 | 不要求，沒有答案的格子是診斷（D241） |
| Lifecycle 的分類 | `semantic`，不新增分類 ID（D243） |
| 試作找到的第 0 階段候選缺口 | 重寫 specdesk 自己的規格之前處理，見 P1-32（D243） |
| 11 §2「刻意排除的範圍」裡的「生命週期」 | 指節點本身的狀態，11 §2 已寫明（D243） |

還要 owner 確認的：整份計畫，以及上面「開工前先確認草案」列出的章節裡還標著〔草案〕的段落。
