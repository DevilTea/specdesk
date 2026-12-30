# RFC：specdesk（Unified Specification Workbench）

- 版本：v3 骨架（2026-11-18），由單檔 v2 拆分重組而來；2026-11-20 完成 open-questions 的所有討論（D1–D110），並依此重排實作階段、決定各章剩下小題的時機（D111–D116）；同日改成集中管理多個專案的平台，新增職責模型和可以替換的登入方式（D117–D125）；並定下阻擋性留言串、合併前限制和 trailer 格式（D126–D130）；2026-11-21 確認第 0 階段的專案初始化、變更集狀態、衝突處理和相關草案（D131–D134）；2026-11-23 第 0 階段的草案全部確認，並決定專案的封存和刪除（D135–D136），2026-11-24 補上既有專案導入的流程和現況截圖（D137），並定下規格的分層、職責模板調整、步驟類資源和 Contract 的分工，以及語意規格的畫面（D138–D142），和探索性內容的核准、草稿不能 merge、QA 模板（D143–D146），以及 Impact 的範圍、影響確認串和通知（D147–D152），並確認第 1 階段相關的草案、Asset 的權限、新的錨點和交接的展開方式（D153–D156），以及第 2 階段相關的草案、證據過期的判斷、翻譯缺漏和切換 Design System 版本的影響範圍（D157–D161），以及 dogfood 只當參考資料、不轉換（D162），並確認剩下的草案，第一版範圍內的草案全部確認（D163–D164），以及全文審查後補上的設定分支、錨點的定案權限、權限 key、證據擷取、Git 憑證和職責解析等決定（D165–D174），以及第 0 階段深入審查後補上的空 repo、衝突單位、以職責身分核准、分支合併的信任邊界、專案狀態和失敗路徑（D175–D187），以及舊程式碼和參考資料移出版控、分支樣式的語法（D188–D189），和 `SPECDESK_SECRET_KEY` 一律必填、同一個資料目錄只能有一個實例、平台政策的預設值，以及 CLI 管理指令、資料庫裡的實例租約、本機帳號的細節、專案 slug 和狀態表的補充（D190–D197），以及 token 的權限選定和調整、最長效期調低時撤銷、管理者撤銷成員的 token、SSH 主機金鑰的確認、認證失效的範圍和遠端 URL 不能改（D198–D203），以及 fetch 間隔的預設值和對外連線不限制（D204–D205），和操作紀錄的「退回」、保存期限（D206–D207），以及沒有備份的變更集在資料目錄遺失時的處理、外來的變更集備份、備份的簽章（D208–D210），以及核准的計數和撤回、Partition 的規則、移除 `specdesk init`（D211–D214），和 git 擁有者不符時的處理、merge commit 的簽章和 bot 身分、解除自稱已 merge（D215–D218），以及 merge 結果不明時可以放棄（D219），和分支合併帶過 Workspace 以外的變更、相同內容不算衝突、合併變更集的初始狀態（D220–D222），以及 MCP 工具一律帶變更集 ID（D223）、簽章綁定專案 slug（D224），以及設定壞掉時用最後一份有效設定、HTTPS token 的到期提醒（D225–D226），以及認證通過但沒有寫入權限的 push 拒絕、P0-20 的驗收方式和崩潰復原的範圍（D227–D229），和寫入衝突中的資源一律要帶目標版本的 expectedRevision（D230），以及選用的 Lifecycle 資源、權威分工、放進第 1 階段、merifold 和 specdesk 的分工（D231–D234），和決策表當 Rule 的選用內文、追認專案狀態的合併規則和實作的選擇、暫時性的 push 拒絕、個人 token 政策改回允許後權限恢復（D235–D239），以及第 1 階段計畫的結束條件、Lifecycle 檢查結果的效力、衍生路徑算進測試依據覆蓋和其他計畫問題（D240–D243），以及 merge 第 1 步 fetch 失敗、結果不明的標示、認證失效時的存取調整（D244–D246），以及節點為單位的 Impact、狀態錨點的衍生示範、Asset 的核准和大小、第 1 階段草案的確認（D247–D250），以及人在 Workbench 上傳 Asset、內嵌節點的軟刪除（D251–D252），以及 title 只能一行、只改順序不算影響（D253–D254），以及重複的內嵌節點 ID（D255），和巢狀合成的 member 路徑、已刪除來源的引用（D256–D257），以及 `{{ref}}` 的顯示與字面寫法（D258–D259），以及架構審查後的決定：Contract 的使用時機、結構化內容是權威、權限類的表、Lifecycle 分析的假設和跨模型檢查、驗證依據的覆蓋、readiness 的四種診斷和豁免、撰寫方法和審查準則、領域定義和非功能需求、對照試驗、寫入的兩個層次、資源模型的重新評估（D260–D270），以及只改 `derivedFrom` 不算影響、`{{ref}}` 換成顯示文字的範圍（D271–D272），以及 `{{ref}}` 的跳脫和近似標記、同名事件的 guard、影響確認串重開的判斷（D273–D275），以及 2026-12-04 的第二輪細節：診斷的歸屬、assertion 的必要標示、豁免和人接受的依據、invariant 錨點的條件、定義類 Rule 的標示、交接過期以 digest 判斷、多份 Lifecycle 的跨模型檢查、dogfood 統計、衍生 Scenario 的寫法和匯出範圍、改名的引用方和紀錄、留言串的狀態和阻擋性、Asset 不算定案分類、歸檔的處理和設定、管理者標記刪除、mention 的寫法和收件匣（D276–D295），以及只用無條件事件走不到 final 的 lint 列成資訊（D296），以及歸檔前標記刪除的內文不進 Git、Decision 的標記刪除（D297–D298），以及改名紀錄隨變更集備份保存（D299），以及中斷事件不算過渡步驟的結果（D300），以及 fold 寫成鏈時遞移合併（D301），以及影響確認綁定上游（D302），以及影響確認在 merge 前重算 D23（D303），以及 2026-12-07 確認 merifold 和 verdifold 搬進 specdesk repo、兩個套件的分工、語意規格之後的發展方向、共用套件和 SpecDesk 的分工、套件暫時不發布、`packages/` 也照 D19 的語言規則（D304–D309），以及 merifold、verdifold 合併成 private 套件 bedrock 和它的命名、共用規則（D310–D311），以及採用訂單付款 spike 的提案（例子表、數值區間、名詞和公式的位置、invariant 連到 Predicate、一致性檢查的診斷）、名詞和資料暫時不擴充實體和關係、公式結果超出範圍算已知矛盾、decision 的 mutation gate 改成條件式工作、supply-chain 設定（D312–D316），以及名詞和 OpenAPI、範例資料 schema 的分工、例子表是 Scenario 的結構化形式（D317–D318），以及 `strictDepBuilds` 在不共用 lockfile 時不生效、改用審查清單和 CI 檢查（D319），以及 owner 在決定頁面逐題確認的基礎重構和 W-03 設計：授權和順序、每個 Rule 和 Clause 一個檔案、名詞節點、例子列的身分、Rule 和 Clause 合併的對照、specdesk 自己的 Lifecycle 格式、statement 的片段陣列和以 ID 引用、全域名稱空間、bedrock 的能力歸屬、`bedrock/decision` 是唯一的決策模型、invariant 錨點的例子範圍、邊界覆蓋和抽樣、多節點豁免、遞移的 Impact、Scenario 的內部模型、格式版本、範例資料以名詞當型別、UI 兩個問題的時機、第 1 階段結束條件 1 的說法（D320–D335），以及 2026-12-08 確認基礎重構的設計 F-00：Rule 和 Clause 合併、Lifecycle 的編譯名稱和「分析結果不變」的意思、`@spec:path:` 用事件 ID 的摘要、digest 包含旗標和 fold（D336–D339），以及名詞的欄位、名稱空間的大小寫和已刪除的定義、MCP 輸入的兩條規則（D340–D342），以及結構化內容統一用編譯模式（D343）、bedrock 的職責邊界（D344），以及檢查能力的改善分兩批（D345）、只改 Rule 的順序不算「這個變更集也改到它」（D346），以及公式的 property-based testing 從 expression 的定義產生（D347），未來的延後項目見 [backlog.md](backlog.md)；2026-11-19 依 01 生命週期、02 區塊地圖、Git 模型、服務設定、Design System、i18n、選配模組、Partition、儲存原則、release 快照、前段流程、規格 repo、Review 儲存和 API 契約的討論更新
- 狀態：**討論中**。
  - 只有標為〔共識〕的內容經過 owner 確認，〔推得〕由已確認的決定直接推得；其他標記見「狀態標記」。
  - 實作照 [docs/plan/](../plan/phase-1.md) 分階段授權：第 0 階段已完成，2026-12-03 起授權第 1 階段；2026-12-07 起先做基礎重構和 W-03，第 1 階段的其他項目暫停到這些完成（D320）。標成〔草案〕的段落要等 owner 確認後才照著實作。
  - 第 0 階段已經完成改名（D88、D89），程式碼是以 uiux `1e82b6db` 為起點改造的 specdesk。
- 更早的單檔 v1、v2 草稿只存在討論過程中，已經被這份取代。

## 定位〔共識：D474〕

規格是團隊和 AI 對齊用的模型：

- **人讀得懂、審得了**：AI 寫、人審。
- **能用輕量形式化方法檢查**：對規格模型本身做證明、Lifecycle 的模型檢查、property-based testing 抽樣和例子求值，證據層級照實標出是證明還是抽樣。檢查的是規格，不是程式。
- **能直接取用來實作和產生測試**：model-based testing 的前半，建模並從模型推出測試依據，交給實作和測試的 Agent；執行測試、和被測系統比對的後半不在 specdesk 的範圍。

判斷什麼值得建模、什麼問題要擋時，以這三點為依據。

**邏輯都要能檢查**〔共識：D496〕：spec 裡跟邏輯有關的內容都應該能建模、能檢查，檢查的層級（證明、有限範圍窮舉、抽樣、例子求值）照實標出，不承諾都能證明；只有文字的邏輯 Rule 是待補的缺口。主觀品質和實測數字不是邏輯，另外標示。「人讀得懂」靠 Workbench 的呈現，儲存格式不要求人看得懂。

## 前提〔共識〕

- specdesk 只提供 MCP 和 Workbench，本身不執行任何 AI Agent。每個 Agent 都是某個人擁有、由那個人指揮的 MCP client。本 RFC 裡的「Agent」都是這個意思（D18，2026-11-18）。
- 一個 specdesk 平台集中管理多個專案；每個專案對應一個專用的規格 repo，Workspace 是其中一個資料夾（D70，2026-11-19；D117，2026-11-20）。
- 對外介面只有 MCP 和 API；Workspace 的檔案是 specdesk 的內部格式，不要求人看得懂（D54，2026-11-19）。
- 這個 repo 的討論文件和程式碼註解都用台灣繁體中文；只有直接給 Agent 讀的 skills 用英文；識別名稱維持英文（D19，2026-11-19）。

## 怎麼讀

想先看 Story、Feature、Rule 和 Scenario 怎麼接起來，或規格怎麼連到 UI、API 與測試，見 [規格導覽：階層、格式與組合](../spec-composition-guide.md)。

1. 先讀 [01 生命週期](01-lifecycle.md)，了解產品要帶使用者走過哪些階段、各階段之間有哪些關卡。
2. 再讀 [02 區塊地圖](02-domain-map.md)，了解各區塊負責管理什麼、誰是權威來源。
3. 各區塊的細節在 `domains/`，跨區塊的機制在 `cross-cutting/`。
4. [decisions.md](decisions.md) 列出已確認的決定，[backlog.md](backlog.md) 列出第一版不做、之後再考慮的項目，兩份都會隨討論更新。[open-questions.md](open-questions.md) 的問題已經全部處理，保留作紀錄。

## 狀態標記

| 標記 | 意思 |
| --- | --- |
| 〔共識：依據〕 | owner 已確認。依據寫決定編號（日期記在 decisions.md）；沒有編號的寫來源或日期；「見各條」表示每一條各自標記 |
| 〔推得：Dn〕 | 由已確認的決定直接推得，不另外確認 |
| 〔已接受：來源〕 | 既有專案已核准的決策（spec-tool #65、widget #12、uiux #491、uiux `.spec/`），可以重用，但新工具可以修訂 |
| 〔實作：來源〕 | 既有程式碼的現況 |
| 〔背景〕 | 依據、資料或參考，不是設計 |
| 〔未來：Dn〕 | 第一版不做，已經決定延後 |
| 〔時機已定：Dn〕 | 內容還沒決定，但已經決定什麼時候決定 |
| 〔草案〕 | 我提出的方案，還沒討論 |
| 〔待討論〕 | 已知要決定，但還沒有方案或有多個選項 |
| 〔推論〕 | 由證據推導，還沒驗證 |
| 〔已轉移：specdesk-spec <commit>〕 | 這一章或這一節已經轉移進 `specdesk-spec`，內容以規格為準並凍結（D456）；commit 是規格裡有這份內容的 `specdesk-spec` commit |
| 〔已轉移、待同步：specdesk-spec <commit>〕 | 已經轉移，但 RFC 之後又改了、規格還沒跟上（[spec-migration-record](../plan/spec-migration-record.md) §4.7 的待同步清單）；同步的變更集 merge 之前還能改，merge 之後改標〔已轉移〕 |

規則（適用 01、02、`domains/`、`cross-cutting/`）：

- 每個 `##` 章節標題都有一個標記；`###` 沒有標記時沿用上一層。
- 條目自己的標記優先於章節的標記。章節標成〔共識：見各條〕時，每一條都要有自己的標記；有標記的段落（例如「**現況**〔實作〕」）涵蓋緊接在後的條目。
- 「問題紀錄」裡的項目：已解決的劃掉並附結論；還沒解決的標〔待討論〕或〔時機已定：Dn〕。
- 劃掉的文字是歷史紀錄，不算狀態。
- 〔已轉移〕〔已轉移、待同步〕不是內容的狀態，和狀態標記並列在標題的最後：整章轉移的標在 H1，一節的標在那一節的 H2、H3（H4 以下不收），範圍是這個標題到下一個同級或更高級的標題之前；凍結的範圍裡不能再有已轉移的標記，待同步的範圍裡可以有。標〔已轉移〕的章節，內容（包括標題那一行和底下的小節）的 sha256 記在 [migrated-frozen.json](migrated-frozen.json)；要改凍結的章節，得同時改清單（`node docs/rfc/tools/check.mjs --update-frozen` 照目前的標記重寫），review 看得到。之後的決策仍記成新的 D 編號，規格的內容走變更集修改（D456）。
- `node docs/rfc/tools/check.mjs` 檢查以上規則、引用的決定編號是否存在、相對連結是否失效，檢查標〔已轉移〕的章節和凍結清單一致（標了卻不在清單、在清單卻沒標、內容或 commit 不符都是錯誤），並列出所有〔草案〕〔待討論〕〔推論〕。

## 章節索引

### 總覽

| 檔案 | 內容 |
| --- | --- |
| [01-lifecycle.md](01-lifecycle.md) | 大生命週期、階段、關卡、回饋循環 |
| [02-domain-map.md](02-domain-map.md) | 各區塊管理的內容、權威來源、彼此依賴 |

### 區塊（`domains/`）

| 檔案 | 區塊 |
| --- | --- |
| [10-ideas.md](domains/10-ideas.md) | 想法與主題（粗略想法、user story 草稿） |
| [11-semantic-spec.md](domains/11-semantic-spec.md) | 語意規格（Story、Feature、Rule、Scenario、名詞、Lifecycle；Contract、Clause 由 D336 併進 Feature、Rule） |
| [12-wireframes.md](domains/12-wireframes.md) | 線框草圖（Agent 畫的低保真草圖） |
| [13-design-system.md](domains/13-design-system.md) | Design System（DESIGN.md、tokens、widgets、主題、viewport、Design System 套件） |
| [14-ui-spec.md](domains/14-ui-spec.md) | 正式 UI 規格（View、Variant、Flow、渲染證據） |
| [15-i18n.md](domains/15-i18n.md) | 多語系（選配模組；具名字典，由 ~~Partition 指定~~ 應用選用，D475） |
| [16-api-contract.md](domains/16-api-contract.md) | API 契約（OpenAPI） |
| [17-state-model.md](domains/17-state-model.md) | 狀態模型：流程和資料一起檢查的語意、證據和分級（格式和寫法檢查做完了，走狀態的檢查還沒實作；編號重用，和 2026-11-19 拆掉的舊 17 章無關） |
| [18-handoff.md](domains/18-handoff.md) | 實作交接（Implementation Context） |
| [19-test-cases.md](domains/19-test-cases.md) | 測試案例（選配模組）與範例資料 |

### 跨區塊機制（`cross-cutting/`）

| 檔案 | 內容 |
| --- | --- |
| [20-storage-identity.md](cross-cutting/20-storage-identity.md) | Workspace 配置、檔案格式、ID、儲存引擎、Asset |
| [21-relations.md](cross-cutting/21-relations.md) | 跨區塊關聯模型 |
| [22-access-approval.md](cross-cutting/22-access-approval.md) | 職責、權限與核准 |
| [23-git-team-server.md](cross-cutting/23-git-team-server.md) | Git、變更集與合併 |
| [24-mcp-skills.md](cross-cutting/24-mcp-skills.md) | MCP 介面與 skills |
| [25-deployment.md](cross-cutting/25-deployment.md) | Container 部署 |
| [26-packaging-migration.md](cross-cutting/26-packaging-migration.md) | 新 repo、舊套件 archive、分階段；merifold 和 verdifold 的位置和分工 |
| [27-review.md](cross-cutting/27-review.md) | 審查與決策紀錄（原本在 17，2026-11-19 拆出） |
| [28-release-snapshot.md](cross-cutting/28-release-snapshot.md) | Release 快照與 schema 升級 |
| [29-platform-accounts.md](cross-cutting/29-platform-accounts.md) | 平台、帳號與登入、平台設定、資料庫 |

### 附錄（`research/`）

| 檔案 | 內容 |
| --- | --- |
| [spec-tool.md](research/spec-tool.md) | spec-tool 調查摘要（2026-11-18） |
| [uiux.md](research/uiux.md) | uiux 調查摘要（2026-11-18） |
| [widget.md](research/widget.md) | widget 套件調查摘要（2026-11-18） |
| [w03-structured-content.md](research/w03-structured-content.md) | W-03 結構化內文的設計提案第二版（2026-12-07，研究紀錄；owner 的決定見 D320–D335） |
| [decision-audit-2026-12-07.md](research/decision-audit-2026-12-07.md) | 決定審查：遷就既有實作的決定（2026-12-07，研究紀錄；owner 的決定見 D320–D335） |
| [f00-foundation.md](research/f00-foundation.md) | 基礎重構的設計提案 F-00，含 Rule 和 Clause 合併的對照 F-B6（2026-12-08，研究紀錄；owner 的決定見 D336–D342） |
| [w03-design-v3.md](research/w03-design-v3.md) | W-03 結構化內文的設計提案第三版（2026-12-09，研究紀錄；owner 的決定見 D354–D368） |
| [p2-widget-core-check.md](research/p2-widget-core-check.md) | 第 2 階段設計：widget-core 0.4.1 實際格式的查證，對照 D407 第 (2) 點的傾向（2026-12-17，研究紀錄） |
| [p2-ds-manifest.md](research/p2-ds-manifest.md) | 第 2 階段設計：Design System 套件 manifest 和 JSON Schema（D116，2026-12-17 由 D448 定案） |
| [modeling-extension.md](research/modeling-extension.md) | 建模擴充的整體設計：操作、時間、集合、定義的組合、ref 和量詞、畫面和 i18n 的對齊、非功能需求，以及問題的分級（2026-12-18，研究紀錄；owner 的決定見 D463–D473） |
| [state-model.md](research/state-model.md) | 狀態模型的設計過程、量測和獨立驗算（2026-12-27，研究紀錄；語意在 [17](domains/17-state-model.md)，決定見 D501–D503、D553–D564、D566、D567、D569–D576、D584–D587） |

## 建議的討論順序

1. 生命週期（01）和區塊地圖（02）：先對齊整體形狀。
2. Design System（13）和 i18n（15）：這兩個會改變 widget 和 renderer 的責任分工，影響最大。
3. 想法與草稿（10）、線框草圖（12）、語意規格（11）：前段流程。
4. 正式 UI 規格（14）、交接（18）、API（16）。
5. 跨區塊機制：多數已經有方向，最後確認；審查（27）和 23 一起討論。
