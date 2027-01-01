# 24 MCP 介面與 skills

[← 索引](../README.md)

## 1. MCP 工具〔共識：D165；工具分組是共識，名稱在實作時決定〕

| 工具 | 用途 |
| --- | --- |
| ~~`get_implementation_context(at, scope, detail, cursor, limit, contextId, gitCommit, uri)`~~ `get_spec_materials(at, scope, materials, detail, cursor, limit, contextId, gitCommit, uri)`（2026-12-19 依 D461 改名） | 實作交接（見 [18 交接](../domains/18-handoff.md) §2「介面和分頁」）；`at` 指定來源，沒有預設值（D84）。2026-12-18 由 D458 改成「取用規格材料」：之後可以指定要哪幾類材料~~，工具改名、參數和 `get_test_basis` 要不要併進來到實作時再定~~（18 §1、§2）〔共識：D458〕。2026-12-18：改名為 `get_spec_materials(at, scope, materials, detail, cursor, limit, contextId, gitCommit, uri)`，不留別名；`materials` 是材料種類的白名單；`get_test_basis` 併進來，是材料 `tests`（18 §2「材料種類」）〔共識：D461〕。現況〔實作：#284〕：已改名、有 `materials`（HTTP 也收，D478）；`tests` 等測試案例模組（18 §2「材料種類」的現況） |
| `sketch` / `update_sketch` | 草圖；`update_sketch` 接受 SourcePatch |
| 轉正操作 | 在變更集裡就地把草圖轉成正式 View：換成所屬 ~~Partition~~ 應用的 Design System 的 widget（2026-12-19 由 D475 修訂；保留 Widget ID）、抽出 i18n key、把 `stage` 改成 `formal`，同一個交易（D63）；每個草圖 widget 可以換成一個 widget、換成一組子樹、刪除或先不指定，並可帶 Variant 和事件的對應（D94） |
| 變更集工具 | 列出、開啟變更集（寫入和變更集操作一律帶變更集 ID，沒有預設的變更集，D223），改目標分支，查看同步狀態和衝突資源；核准、merge 和分支合併不提供 MCP 工具，由人在 Workbench 執行，或用個人 token 透過 API 執行（D22、D83、D85、D124） |
| 語意節點的批次寫入工具 | 一次呼叫送出一組操作（例如建立 Feature 連同它的 Rule、搬移 Rule、調整關聯），在同一個交易裡完成；另外提供幾個聚焦的讀取工具（D67）。2026-12-18：章的清單（`chapters` 操作）、Feature 的所屬章和順序（`create`、`move` 帶 `place`）也在這裡寫，大綱的讀取照章的順序回傳 Feature（D460，見 [11](../domains/11-semantic-spec.md) §6「章」） |
| 測試依據覆蓋的讀取工具 | 讀追溯矩陣的測試依據覆蓋（每條 Rule 的依據種類和層級），和 Workbench 的追溯矩陣同一份計算；屬於 D67 的聚焦讀取工具（D425）。實作是 `get_coverage(at, feature, offset, limit)`：來源和交接一樣由 `at` 指定、沒有預設值，回應和 Workbench 追溯矩陣的 HTTP 讀取相同〔推得：D84、D425〕 |
| Design System 瀏覽工具 | 讀取各 Design System 目前版本的 metadata、widget catalog、範例、tokens、主題、viewport、DESIGN.md 和實作參照，比對兩個版本的差異。specdesk 不撰寫 Design System（D33） |
| `upload_design_system` | 把在 specdesk 之外產製的 Design System 套件（npm tarball，D41）上傳到變更集；服務驗證靜態 manifest 和 export interface，用 hash 識別版本（D30、D42）（2026-12-18 由 D472 補充：manifest 讀不懂是 A 級，上傳拒絕；內容不合 manifest schema 是 B 級，由 G1 擋 merge）。2026-12-18 起 manifest 也宣告字典的訊息語法（D470，[15](../domains/15-i18n.md) §2.2） |
| （無） | 專案的 G0 只在 Workbench 由專案管理者執行，不提供 MCP 工具；G0 完成前這個專案的 MCP 工具都回應「尚未設定」（D117） |
| 目前身分和範圍的讀取工具 | 回傳 token 的擁有者、token 代表的職責（D179）、可用的權限，以及這些職責附帶的撰寫指引，讓 Agent 撰寫前就知道自己的邊界（D122） |
| API 契約的寫入工具 | JSON Patch 整批原子套用，另外提供整份取代；寫入時驗證；`operationId` 透過原子改名修改（D79） |
| 範例資料的寫入工具 | 建立、修改、軟刪除範例資料；~~指定 schema 時寫入驗證（D91）~~ 2026-12-18 依 D472 改正：值不符合名詞是 B 級，寫入不擋、回應附診斷，validate 報 error、擋 merge（D333，[19](../domains/19-test-cases.md) §4） |
| 測試案例的寫入工具 | 建立、修改測試案例的步驟、`verifies`、前置條件和範例資料；可以從 Scenario 或 Flow 建立（D92） |
| ~~`get_test_basis(scope)`~~ | ~~只回傳和測試有關的依據：Rule、Scenario、Flow、API operation、測試案例、範例資料；範圍可以是 Feature、Flow、Partition 或 API operation（D93）~~ 2026-12-18 由 D461 修訂：不另外做這個工具，測試依據是 `get_spec_materials` 的材料 `tests`〔共識：D461〕 |
| `validate(scope?, wait?, recheck?)` | 所有區塊的結構檢查，加上證明和抽樣算到哪裡（`checks`）；`wait` 等到算完或等到上限（D499，[11](../domains/11-semantic-spec.md) §6「證明和抽樣在哪裡算」）；`recheck` 和 `wait` 一起用，時間不夠而沒有查完的狀態模型主張再算一次（D593，[17](../domains/17-state-model.md) §9.4）；`mergeBlocked` 說 merge 會不會因為內容拒絕，擋的每一筆標 `blocksMerge`，還不知道時是 null，只有 false 才表示內容不會擋〔推得：D472、D499〕（[22](22-access-approval.md) §3「事先看 merge 會不會被內容擋下」） |
| `get_changes(base?)` | 跨區塊的語意 diff，預設比較變更集和目標分支；只改顯示提示的節點在 `hintsChanged` 寫出是哪一個（D534） |
| `get_impact(refs \| base)` | 變更影響分析 |
| `prepare_work_items(scope)` | Issue 草稿，不呼叫平台 |
| 主題的寫入工具 | 建立、修改、軟刪除主題（D63–D65） |
| 字典的寫入工具 | 建立字典、管理 Locale、寫入 key 和翻譯；key 透過原子改名修改（D53、D57）。2026-12-18 起也寫 key 的變數宣告 `params`（D470，[15](../domains/15-i18n.md) §2.2） |
| Workspace 配置的寫入工具 | 模組、~~Partition、~~Workspace 設定，包括核准規則和分支政策（D46、D51、D124；2026-12-19 由 D475 拿掉 Partition） |
| Asset 的寫入工具 | 上傳、替換、軟刪除 Asset（D154）；人也可以透過 Workbench 和 HTTP API 做同樣的操作（D251） |
| 通用的原子改名 | 「名稱就是契約」的識別名稱都透過原子改名修改，同時更新所有引用（D57） |
| 變更集的生命週期 | 標成可以審查、改標題、放棄變更集（D132、D145） |
| 影響確認和通知 | 開影響確認串、mention 成員或職責、讀取收件匣（D148、D150）；確認只能由人在 Workbench 執行 |
| 證據擷取 | 對變更集、長期分支或 tag 觸發正式證據的擷取（D170） |
| 既有工具 | View、Flow、Review、證據，沿用並依 #491 精簡；View 的撰寫操作改用以 ID 指定 widget 的操作，可以寫 widget 的內部 ID 或 `key`，操作的名稱和欄位等試寫規格有結果再定（D445） |

**第 1 階段補充的工具**〔共識：D250〕：上表的分組不變，以下是第 1 階段在既有分組裡增加的能力；名稱照樣在實作時決定。

| 分組 | 增加的能力 |
| --- | --- |
| 語意節點的批次寫入工具 | 操作種類加上 Lifecycle 的建立、修改、軟刪除；Rule~~、Clause~~ 的 `anchors` 和決策表；Scenario 的 `eventPath`；statement 裡的 ~~`{{ref:<內部 ID>}}`~~ 引用（D324 之後是片段陣列，[21](21-relations.md) §2）。`define()` 的 error 和 [11](../domains/11-semantic-spec.md) §2 的寫入錯誤讓整批寫入失敗，其他檢查結果附在回應的診斷裡（2026-12-18 由 D472 修訂：只有 A 級的無法存放讓整批寫入失敗，B 級以下附在回應的診斷裡，見 [21](21-relations.md) §4「問題的分級」）；同一批裡新建的資源用暫時代號互相引用（見下方）；代號只在同一次工具呼叫裡有效，範例資料、Asset 這些有自己工具的資源要先建立，再用它的 ID 引用〔推得：D250〕 |
| 語意節點的讀取工具 | 讀一個 Lifecycle 時可以選檢視：模型、可用事件表、折疊後的抽象圖、mermaid 狀態圖、錨點對照（[11](../domains/11-semantic-spec.md) §7.5）；讀決策表時附上檢查器的結果 |
| `validate(scope?)` | 包含 Lifecycle 和決策表的全部檢查（[11](../domains/11-semantic-spec.md) §7.4、§8） |
| 衍生的 Scenario | 依 Lifecycle 和覆蓋方式回傳模型衍生的 Scenario 和測試路徑，不寫入任何資源；在模型上重放一條 `eventPath`，回傳走到的狀態或走不通的位置 |
| 通用的原子改名 | ~~支援 Lifecycle 的 member、狀態和事件名稱（[20](20-storage-identity.md) §3）~~ D323 之後 Lifecycle 改名只改元素的 `key`，用一般的寫入，不需要原子改名 |
| `get_impact(refs \| base)` | 被改的是 Lifecycle 時附上行為差異（[21](21-relations.md) §5；欄位是 `lifecycles`，給 `refs` 時沒有比較的基準、沒有這個欄位〔推得：D243、D250〕）。只給 `refs`、沒有 base 時照最壞情況列：給 Rule 時把它的定義全部當成改了；給 Scenario 時列出這個 Scenario 的每一列（D404） |
| Review | 開留言串、回覆、標成 `ready`，錨點照 [27](27-review.md) §3；resolve、dismiss 和接受 `ready` 只能由人執行，不列在 MCP（定案權限不能給 Agent token，D122）。開影響確認串在上表「影響確認和通知」那一組，人和 Agent 都能開；確認（resolve）只在 Workbench（D148） |

- Gherkin 匯出照 D59 走 API，不另外提供 MCP 工具；Agent 要看 Gherkin 時用「衍生的 Scenario」或讀 Scenario 的步驟〔共識：D250〕。
- **批次裡的暫時代號**〔共識：D250〕：新資源的 ID 由工具配發（D134），呼叫端事先不知道，所以同一批裡「建立 Feature 和它的 Rule，再建立 `demonstrates` 這條 Rule 的 Scenario」需要另一種寫法。
  - 建立操作可以帶一個暫時代號，例如 `"alias": "tmp:feature1"`（2026-12-18：`chapters` 操作裡的新章也可以帶，見 [11](../domains/11-semantic-spec.md) §6「章」〔共識：D460〕）；同一批的其他操作在任何寫內部 ID 的地方都可以改寫 `tmp:` 開頭的代號，包括關聯、~~`{{ref:…}}`~~ statement 的引用片段（D324）、`anchors` 的 `lifecycleId`、`eventPath`、決策表條件的 `lifecycleId`。
  - 代號只在這一次呼叫裡有效，交易裡先配發 ID、再把代號換成 ID，寫進檔案的一律是內部 ID。
  - 回應附上代號 → ID 的對照表。代號重複、或引用了這一批沒有定義的代號時，整批拒絕。
- **基礎重構之後的批次寫入**〔推得：D321、D323、D324、D336〕：
  - 資源的種類是 Story、Feature、Rule、Scenario、名詞、Lifecycle（D336 之後沒有 Contract、Clause）。Rule 的資料帶 `parent`；Feature 的資料不帶 Rule，要一次建立 Feature 和它的 Rule 就在同一批裡分別建立，用暫時代號連起來（[11](../domains/11-semantic-spec.md) §2）。
  - 建立和搬移 Rule 時用位置（最前、最後、某條 Rule 之前或之後）表示順序，呼叫端不寫 `rank`；搬移是改 `parent` 或位置，ID 不變；不再有內嵌節點的 `owner` 參數；`expectedRevisions` 以資源為單位，Rule 用自己的 revision（D230 照舊）。
  - statement、名詞的 `definition`、Scenario 的步驟接受片段陣列或含 `{{ref:<ID、tmp 代號或名詞 key>}}` 的字串，近似但不合法的標記照文字存並附提示（[21](21-relations.md) §2）〔共識：D342〕。
    - Rule 的 statement 另外接受 `{{number:<原文>}}`（數值片段）和 `{{plain:<原文>}}`（純文字片段），寫法和近似的寫法照 [21](21-relations.md) §2「數值和純文字的標記」〔推得：D342、D413〕。
  - 名詞的讀取：用 ID 讀單一節點和其他節點相同；讀單一節點的工具也可以用名詞的 `key` 讀（下方「結構化內文的工具」，只看沒刪除的名詞，D341）；大綱列出名詞（`key`、`title`），搜尋比對名詞的 `key`、`title` 和 `definition` 的文字〔推得：D321、D323、D324〕。
  - Lifecycle 的輸入和輸出是 key 檢視：以 `key` 為 key、`id` 放在裡面；寫入是整份取代，元素依 `id`、沒有 `id` 時依同範圍的 `key` 對應既有元素，找不到的 `key` 是新元素（[11](../domains/11-semantic-spec.md) §7.2）〔共識：D342〕。
  - Lifecycle 的改名就是一般的寫入（D323），MCP 的 `rename_contract_names` 拿掉；「通用的原子改名」這一組等 i18n key、`operationId` 的模組再實作（Widget ID 由 D445 改成內部 ID 加 `key`，不需要原子改名）。

**結構化內文的工具**〔共識：見各條〕：

- 讀寫工具接受和回傳名稱（名詞、公式、Predicate、決策表）和 Lifecycle 元素的 `key`，寫入時換成內部 ID〔共識：D323、D324〕；statement 的工具接受片段陣列，也可以接受字串再轉換〔共識：D324〕。
- 提供唯讀的試算工具：在變更集上對給定的輸入算公式、Predicate 和決策表，不寫入；工具說明寫明預期值要從需求寫，不照抄算出來的值〔共識：D328〕。
- ~~工具的名稱、參數和查名稱的讀取工具，和 W-03 一起設計〔待討論〕；W-03 設計第二版 §5 是草案。~~ 工具的名稱和參數照 §1 在實作時決定；W-03 的工具要涵蓋的內容照 [W-03 設計第三版](../research/w03-design-v3.md) §5 定下〔推得：D165、D306、D341、D342、D356〕：
  - 批次寫入涵蓋名詞的 `type`、Rule 的 `expression`（包括 `properties`）和 `decisionTable`（包括 `guards`）、錨點的 `predicate`、Scenario 的 `examples`、步驟的值佔位；名詞和決策表元素的 key 檢視照 D342 第 1 點，例子列的 ID 和整份取代照 D356。範例資料的 `noun` 走範例資料的工具。
  - 查名稱的讀取工具：依前綴或種類列出名稱、種類、型別摘要、持有它的節點和被引用的次數，只列沒刪除的定義（D341）。
  - 讀取：Rule 附上編譯後的依賴、由結構產生的文字（D306）、值域、證明和抽樣的結果、決策表的區域；Scenario 附上每一列的求值結果、位置、邊界和建議的例子列；名詞附上 JSON Schema 和被誰引用。
    - 2026-12-16 實作（D425）：Scenario 的邊界以它示範或例子列算到、有門檻或宣告範圍端點的 Rule 為單位，邊界覆蓋算整個 Workspace 的例子列，建議的例子列只列那條 Rule 沒涵蓋的邊界，和 Workbench 的 Rule 檢視同一份計算；這幾項和名詞的被誰引用都從變更集 head 的索引讀〔推得：D84、D250、D425〕。

**依專案提供端點**〔共識：D117、D123〕：每個專案有自己的 MCP 端點（例如 `/projects/<slug>/mcp`），token 只屬於一個專案。

**建模擴充的寫入**〔共識：D463–D468〕：語意節點的批次寫入工具加上操作的建立、修改、軟刪除（[11](../domains/11-semantic-spec.md) §2「操作」），錨在操作上的 Rule、`expression.effects`，名詞的新型別和 `definedBy`，Scenario 的 `when` 指向操作和例子表的 `{ outcome }`、`{ after }` 欄。寫入時只拒絕 A 級，其他照上一條附診斷〔共識：D472〕。API 契約的寫入工具寫 API operation 的 `operation` 和結果對應，跟著第 4 階段的 API 模組實作（[16](../domains/16-api-contract.md) §1，D473）。

**依權限列出工具**〔共識：D122〕：token 沒有撰寫權限的分類，不列出那個分類的寫入工具；寫入範圍外的資源時拒絕並回傳診斷。

**依模組列出工具**〔共識：D46〕：沒啟用的模組不列出它的工具，也省下 Agent 的 token。i18n 工具讀寫、匯出的都是字典的原始資料（D53）。

**對外介面**〔共識：D54、D55〕：MCP 和 API 是唯一的對外介面，Workspace 的檔案是內部格式。輸出可以是整包資料，也可以用參數限制範圍。

**規格撰寫只用 MCP**〔共識：D269〕：這是第一版的範圍選擇，不是必要條件；必要的是所有寫入都經過服務（[22](22-access-approval.md) §1）。透過 HTTP（個人 token）開放批次寫入、給匯入和遷移使用，在 dogfood 之後評估（§3）。

設計原則〔共識：交接文件 §7〕：從 Agent 的實際工作流程出發，不是內部有一個方法就暴露一個工具。要考慮上下文大小、分頁、摘要、精確引用、版本一致性和 token 成本。

## 2. Skills〔共識：2026-11-18〕

- **MCP 已經有正式做法**：SEP-2640「Skills Extension」已經是 Final（2026-09-13），extension 識別碼是 `io.modelcontextprotocol/skills`。
  - skill 以 `skill://<path>/SKILL.md` 等 Resource 提供；
  - 伺服器要實作 `skills/list` 和 `skills/get`。
- **Agent 端的支援還不普及**：2026-09 的調查顯示，Claude Code、Claude Desktop、Cursor、VS Code Copilot 都還沒實作。第 6 階段發佈前再查證（D165）。
- **兩條路都提供**，共用同一份 skill 原始檔：
  1. 隨 npm 套件發布，另外提供安裝到專案 skills 目錄的指令；
  2. 透過 MCP 實作 SEP-2640，並在 server instructions 裡列出 `skill://` URI，讓只會讀 MCP Resource 的 Agent 也能使用。
- **涵蓋範圍**：啟用與設定、各區塊的操作、Design System 套件的規格和產製（D30、D34）、草圖、轉正、交接。
- **語意規格的撰寫方法和審查準則**〔共識：D266〕：語意規格的 skill 分成~~兩份文件~~方法、按需要讀的檔案和審查準則三部分〔推得：D266、D522〕（2026-12-25 照現況更正，見第 3 點），在 dogfood 期間修訂：
  1. 撰寫方法：句型（把 EARS 的句型對應到錨點和 Rule；把 Design by Contract 的前置條件、後置條件、不變式對應到錨點的種類）、粒度、每條需求都要回答的失敗和例外問題、表示法的選擇、定義放在哪裡；
  2. 審查準則：給 review Agent 和人用，依 IEEE 29148 的品質特性。
  3. 按需要讀的檔案〔推得：D266、D522、D523〕（2026-12-25）：撰寫方法的細節照需求的種類拆開（資料、公式、清單、決策表、操作、Lifecycle、例子、檢查結果），另有一份工具說明；入口 `SKILL.md` 先判斷需求屬於哪一種，再指到要讀的那一份，不必一次全部讀完。撰寫方法和審查準則的內容和目的不變。
- skill 列出不該用 Lifecycle 的反例〔共識：D262〕。
- skill 裡結構化內文的部分和 W-03 一起設計，P1-29 的相關部分拉進 W-03 實作〔共識：D320〕；skill 提醒預期值要從需求寫〔共識：D328〕。
- ~~skill 的撰寫方法寫出單一 list 的量詞寫法：「每一筆都符合」寫成「不符合的筆數等於 0」，「至少一筆符合」寫成「符合的筆數大於 0」，並提醒這類主張多半只到例子或抽樣的證據〔共識：D420〕。~~ 量詞的寫法由 D467 取代：直接寫 `forall`、`exists`、`count`，證據的層級照工具回報的寫〔推得：D467、D496〕（2026-12-25 更正）。skill 的 Lifecycle 部分（P1-29）要寫計數器 member 的寫法〔共識：D416、D417〕。
- skill 提醒寫 Rule 的時候就標好「不需要正規化」〔共識：D412〕和 statement 裡的數值片段、純文字片段〔推得：D412、D413〕，不要等 review 之後才補：兩者都算在 Rule 的 digest 裡，之後才補會讓交接變舊、讓綁在這條 Rule 上的豁免失效；改寫 statement 時送回讀到的片段陣列或帶標記的字串，送回顯示字串會丟掉標示。

## 3. 問題紀錄

- ~~語意節點的撰寫工具粒度~~：批次寫入工具加上聚焦的讀取工具（D67）。
- 常見 Lifecycle 修改的 MCP 巨集操作〔時機已定：D262〕：dogfood 之後評估。
- 透過 HTTP（個人 token）開放批次寫入，給匯入和遷移使用〔時機已定：D269〕：dogfood 之後評估（§1、[22](22-access-approval.md) §1）。
