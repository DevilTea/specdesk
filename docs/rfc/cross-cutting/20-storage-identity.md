# 20 Workspace 配置、檔案格式、ID、儲存引擎

[← 索引](../README.md)

## 1. 已確認〔共識：見各條〕

- **一個 Workspace、一套儲存引擎**〔共識：D4〕，沿用 uiux 的引擎：
  - 每個資源一個 revision；
  - ~~跨程序鎖~~：只有服務會寫自己的 clone（D25），改成服務內、由應用層管理的鎖（D120、D134）；
  - 交易日誌，崩潰後可以復原，放在服務的資料目錄（D115）；
  - ~~impact acknowledgement：刪除或改名會影響其他資源時，呼叫端要明確確認~~：不沿用，改用事先查詢 Impact 和影響確認串（D174，見 [21](21-relations.md) §5、[27](27-review.md) §3.1）。
- **檔案格式**〔共識：D59，修訂 D5〕：所有資源（包括語意節點）都用 pretty-printed JSON，key 固定排序，讓 diff 好讀、外部工具好處理。拿掉 `-merge`，但服務同步時仍然以資源為單位判斷衝突，不使用行層級合併（D176，見 [23](23-git-team-server.md) §4）。Gherkin 改成透過 API 匯出；原本 Markdown 內文的備註改成 `notes` 欄位。
- **Git-native**〔共識：2026-11-18〕：所有權威內容都是 Git 管理的檔案，不用資料庫當權威來源（資料庫能放什麼，D72 修訂，見 §2.1）。
- **檔案是內部格式**〔共識：D54〕：Workspace 的檔案配置是 specdesk 的內部格式，不要求人看得懂。人、Agent、產品程式碼都不直接讀寫這些檔案，對外介面只有 MCP 和 API。所以本章的檔案配置可以隨實作調整，不影響任何外部使用者。
- **專用的規格 repo**〔共識：D70〕：Workspace 是規格 repo 裡的一個資料夾，路徑在 G0 指定；repo 裡其他檔案由人維護，specdesk 不碰。
- **兩層儲存**〔共識：D72〕：見 §2.1。
- **內部 ID**〔共識：D57〕：見 §3。
- **schema 升級**〔共識：D62〕：附上單向的升級程式，升級本身是一個變更集；不保留舊格式的讀取能力。Workspace 記錄寫入它的 specdesk 版本（D60）。見 [28](28-release-snapshot.md)。
- **軟刪除**〔共識：D58〕：見 §4。

## 2. Workspace 檔案配置〔共識：D153；方向，內部格式和檔名細節在實作時決定〕

```text
<規格 repo>/.specdesk/              # 預設名稱（D89）；路徑在 G0 指定（D70）
├── workspace.json                  # manifest、Workspace 設定、啟用的模組（Partition 和指派由 D475 拿掉）
├── semantic/
│   ├── stories/<id>.json
│   ├── features/<id>.json
│   ├── chapters.json               # 章的清單，有順序（D457、D460）
│   ├── rules/<id>.json             # Rule，每個節點一個檔案（D321；D336 之後沒有 Clause）
│   ├── nouns/<id>.json             # 名詞（D321）
│   ├── operations/<id>.json        # 操作（D463），不屬於 Feature
│   ├── lifecycles/<id>.json
│   └── scenarios/<id>.json
├── ui/
│   ├── views/<id>.json             # 含 stage、所屬應用（D475，原本是 Partition）、links
│   └── flows/<id>.json
├── topics/<id>.json                # 主題（D64）
├── fixtures/<id>.json              # 範例資料（D91）
├── tests/<id>.json                 # 測試案例（D92）
├── api/<id>.json                   # API 契約文件，帶 kind（D79、D80）
├── reviews/                        # 已歸檔的留言串和 Decision，只新增不修改（D73、D74）
├── assets/<id>/
├── design-systems/
│   ├── <id>.json                   # 具名的 Design System，記錄目前使用的版本（D52）
│   └── sha256/<hash>               # Design System 套件，只保留目前被引用的版本（D41、D42、D52）
└── i18n/<字典 id>/                  # 具名字典的設定和各 Locale 的內容（D53）
```

- ~~2026-11-24 的版面是 `features/<id>.json` 內嵌 Rule、`contracts/<id>.json` 內嵌 Clause（D153）。~~ 2026-12-07 改成每個 Rule、Clause 一個檔案，帶 `parent` 和 `rank`；名詞也是自己的檔案〔共識：D321〕。Rule、Clause 的路徑照 D321 是 `semantic/rules/<id>.json`；~~名詞的資料夾名稱和檔案的欄位由基礎重構的設計（F-00）定案〔待討論〕。~~ 名詞的資料夾是 `semantic/nouns/`，欄位見 [11](../domains/11-semantic-spec.md) §2「名詞」〔推得：D321〕。
- 2026-12-08 起沒有 `contracts/` 資料夾：Contract 和 Clause 由 D336 改寫成 Feature 和 Rule〔共識：D336〕。
- 操作（2026-12-18）是一個操作一個檔案，放在 `semantic/` 底下，分類 `semantic`，比照名詞〔推得：D243、D321、D463〕；資料夾的名稱（例如 `semantic/operations/`）實作時定。
- Lifecycle 放在 `semantic/lifecycles/<id>.json`，每個 Lifecycle 一個檔案；~~決策表是 Rule、Clause 的內容，跟著 Feature、Contract 的檔案存放~~〔共識：D250〕（D231、D235，見 [11](../domains/11-semantic-spec.md) §7、§8）。決策表是 Rule~~、Clause~~ 的內容，D321 之後跟著 Rule~~、Clause~~ 自己的檔案存放〔推得：D250、D321〕。
- Lifecycle 元素、公式、Predicate、決策表、例子列這些內嵌的定義各有工具配發的 UUIDv7，同一個資源改寫時照 ID 保留，換到另一個資源就是新的 ID；所以 §7 的「ID 唯一」對它們同樣成立，同一個 ID 出現在兩個檔案時 validate 報 error、擋 merge〔推得：D57、D321〕。D352、D356 之後呼叫端可以帶回元素的 ID，兩個變更集可能各自把同一個 ID 帶進不同的檔案（例如同一個例子列 ID 進了兩個 Scenario），所以這不只是繞過服務的修改；validate 照樣報出重複〔推得：D352、D356〕。
- Workspace 的 `schemaVersion` 在第一次公開發佈之前維持 1（D112），F 和 W-03 改格式時不寫升級程式；schema 政策（`src/persistence/schema-policy.ts`）加上一張「schemaVersion → 格式」的表，第一次公開發佈時凍結，之後每改一次格式就加一個版本和升級程式（D62）〔推得：D62、D112、D332〕。
- 渲染證據是衍生資料，不進 Git（D61）；快取放在服務的資料目錄，每個專案一個子目錄（D134）。
- `workspace.json` 的 Workspace 設定也包括分支政策（D83）、能否核准自己的變更（D23）和核准規則（D124）。
- 覆蓋缺口擋不擋 G2 的設定〔共識：D472〕：每一種覆蓋缺口（測試依據、UI 需求、UI 的結果和狀態、D455 的目標、其他 Locale、正式證據過期）都可以設定成擋 G2，預設不擋；設定的名稱和形狀實作時定。
  - 現況〔實作：#288〕（名稱和形狀照 D482 (1)，讀的位置照 D482 (3)）：`handoff.blockingCoverageGaps`，選填的清單，值是 `testBasis`（測試依據）、`uiRequirements`、`uiOutcomes`、`exampleTargets`（D455 的目標）、`otherLocales`、`staleEvidence`，不能重複，沒寫時都不擋；`update` 照 `branches`、`approvals` 整個欄位取代。交接讀它的來源 commit 上的設定。第 1 階段查得出來的只有 `testBasis`（`coverage.no_evidence`）和 `exampleTargets`（`coverage.example_target`：目標沒有預期相符的列命中），其他種類跟著各自的模組。來源上的 Workspace 設定讀不到或不合法時，覆蓋缺口照預設不擋 G2（2026-12-27 由 D578 修訂：只有取用材料照這樣，正式交付要拒絕，正式交付在第 6 階段實作），`readiness.advisory` 多一項 `handoff.settings_unreadable`（種類是檢查沒有完成；不屬於節點，`finding` 帶 `file: 'workspace.json'`、不帶 `node`，D483 (5)）；不合法的設定本身由 validate 擋 merge（D483 (4)）。
- Review 歸檔的設定〔共識：D291〕：`review.archive.waitHours`（1–168，預設 24）、`review.archive.offPeakHour`（0–23，UTC 的整點，預設 3）、`review.archive.maxCommitBytes`（256 KiB–8 MiB，預設 1 MiB），意思見 [27](27-review.md) §4 第 9 點。

### 2.1 兩層儲存〔共識：D72〕

| | Git（權威） | 平台資料庫：SQLite 或 PostgreSQL（不進 Git，D120） |
| --- | --- | --- |
| 放什麼 | 規格內容；已經定案的協作紀錄（例如歸檔的留言串和 Decision） | 只能是三種：可以重建的資料（快取、索引）；營運用或機密的資料（session、操作紀錄、加密的憑證）；進行中、之後會歸檔的協作狀態（例如 `open` 的留言串） |
| 遺失時 | 不可以遺失 | 只會失去進行中的討論和操作紀錄，其他都能重建 |

- 證明和抽樣的結果只放在伺服器的記憶體，照內容快取（[11](../domains/11-semantic-spec.md) §6「證明和抽樣在哪裡算」）；重開之後重新算，結果相同〔推得：D72、D499〕〔實作：#302〕。
- 資料庫不放在 repo 的 working tree 裡，因為每個變更集都有自己的 worktree，資料庫必須讓它們共用。
- 2026-11-20 起整個平台共用一個資料庫，用專案 ID 區分；可以用 SQLite（放在資料目錄）或 PostgreSQL（D117、D120，見 [29](29-platform-accounts.md) §5）。帳號、成員、職責、token、Git 認證屬於「營運用或機密的資料」。
- 資料目錄的位置依部署而定，見 [25 部署](25-deployment.md)。


## 3. ID〔共識：D57〕

- **specdesk 自己的資源一律用內部 ID 建立關聯**：~~Partition~~ 應用（2026-12-19 由 D475 修訂）、Design System、字典、View、Flow、語意節點、測試案例、範例資料等。顯示名稱可以隨時修改，不會破壞關聯。
- 所有資源共用同一個 UUID 空間。新資源一律由工具配發 UUIDv7，呼叫端不能指定〔共識：D134〕。
- ~~從 uiux 轉換過來的 v4 ID，讀取時仍然有效〔共識：D134〕~~：不轉換 uiux 的資料（D162），所以不會有 v4 ID（D165）。
- **名稱本身就是契約的識別**，保留名稱，只能透過原子的改名操作修改，同時更新所有內部引用：
  - i18n key（產品程式碼用的就是它）；
  - Locale 的 BCP 47 標籤；
  - ~~Widget ID（View 內唯一）~~：2026-12-17 由 D445 改成系統配發的內部 ID 加 View 內唯一的 `key`，引用存內部 ID，`key` 可以直接修改〔共識：D445〕；
  - API 的 `operationId`（D79）。
  - ~~Lifecycle 的 member、狀態和事件名稱〔共識：D250〕：錨點、決策表的條件、Scenario 的 `eventPath`、衍生的 Gherkin 和產品測試都用它們（D231、D235）。寫法是英文識別名稱（小寫開頭的 camelCase），中文放在 title 和敘述欄位。不重複的範圍分三種：member 名稱之間、同一個 member 的狀態名稱之間、公開事件名稱之間；不同範圍可以同名（見 [11](../domains/11-semantic-spec.md) §7.2）。試作的資料裡有不符合 camelCase 的名稱（例如專案模型的 `allow_*` 事件），當 fixture 時要改名。修改模型可以刪掉還被引用的名稱，引用照 D110 處理（[11](../domains/11-semantic-spec.md) §7.3）。改名用 merifold 0.2.0 的 `renameConfig`，加上 specdesk 在同一個交易裡更新所有引用（D234，見 [11](../domains/11-semantic-spec.md) §7.6）。~~ 2026-12-07 由 D323 修訂：Lifecycle 的元素帶內部 ID，引用方存 ID，member、狀態、事件的 `key` 可以直接修改，不再是這裡的識別〔共識：D323〕。
  - ~~Variant 名稱~~：Variant 改用內部 ID，名稱可以自由修改（D108）。
  - 名詞、公式、Predicate、決策表的名稱不在這個清單裡：引用存內部 ID，名稱可以直接修改〔共識：D324〕。
- **Design System 套件宣告的名稱**（widget 類型、viewport、主題）由外部套件定義，specdesk 改不了；切換版本時靠影響分析找出受影響的地方（見 [13](../domains/13-design-system.md) §6）。
- 證據和 Design System 套件用 sha256 識別。

## 4. 軟刪除〔共識：D58〕

- 刪除只是加上已刪除的標記，保留內部 ID 和基本資料。
- 指向已刪除資源的引用產生警告，不擋 merge；在交接範圍內則列為 G2 的阻擋條件（D110）。
- 已刪除的資源預設不出現在列表和交接裡；錨定在它上面的 Review 留言仍然看得到。
- 可以在變更集裡復原。
- ~~Lifecycle 的原子改名會一起改寫已軟刪除的引用方，是「刪除時內容不變」的例外（見 [11](../domains/11-semantic-spec.md) §7.6）〔共識：D286〕。~~ D323 之後改名只改元素的 `key`，引用方不動，這個例外不再需要〔共識：D323〕。
- 這也解決了變更集之間的問題：變更集 A 刪掉資源 X、變更集 B 同時新增指向 X 的引用，A 先 merge 之後，B 的引用指向的是「已刪除」的 X，驗證能清楚報出來，不會變成無法解析的懸空引用。
- **永久清除**〔共識：D97〕：第一版不做，列入 [backlog](../backlog.md)。已刪除的資源不出現在列表和交接裡，留著幾乎不造成干擾；清除要確認所有開著的變更集都沒有引用它，已歸檔的留言串也會失去錨定對象；Git 歷史仍然保留檔案，省不了多少空間。之後要做時，由人在變更集裡明確執行，並保留只有 ID 和「已清除」標記的墓碑，讓引用仍然解析得到。

## 5. ~~Partition~~（2026-12-19 由 D475 拿掉）〔共識：D475〕

- 2026-12-19 由 D475 修訂：Partition 不再是核心概念。Workspace 設定不再有 Partition，初始化不建立 `default`；語意規格（Feature、Rule、Scenario、名詞、Lifecycle、操作）不分前後台，一律共用。
  - 前後台的 UI 分組改成 UI 模組的應用：每個 View 屬於一個應用，應用指定 Design System 和字典，見 [14](../domains/14-ui-spec.md) §2。
  - 取用材料、覆蓋和 Impact 的前後台範圍用推的，見 [18](../domains/18-handoff.md) §2 第 0 步。
  - 程式裡的 `partitions` 和 `default` 排在第 1 階段「之後的工作」拿掉（[plan/phase-1](../../plan/phase-1.md)）。
  - 現況〔實作：#287〕（2026-12-19）：Workspace 設定沒有 `partitions`，初始化不建立 `default`。MCP 的 `update_workspace_settings` 和 HTTP 的設定寫入不再接受 `add_partition`、`rename_partition`、`remove_partition`：輸入檢查回 `malformed_payload`，診斷的訊息說明這個修改已經拿掉（D475），工具清單的 JSON Schema 不列它們。回應不再有 `partitionId`、`assignedPartitionIds`；`workspace.no_partition`、`workspace.last_partition`、`workspace.partition_not_found`、`workspace.invalid_partition_name`、`workspace.invalid_partition_id`、`workspace.duplicate_partition_name` 這些代碼拿掉，MCP 工具說明、Workbench 文案和 skill 不再提 Partition。`schemaVersion` 維持 1，沒有升級程式（D475 (8)）。
  - 現況〔實作：#287〕：已經初始化、帶著舊的 `partitions` 的 Workspace（例如 homelab 的 `specdesk-spec`），照 owner 2026-12-19 在對話中的決定「暫時忽略並警告，寫入時拿掉」：讀到頂層的 `partitions` 時不拒絕、不檢查內容，Workspace 設定的檢視帶提醒 `workspace.ignored_field`（代碼是實作時定的）；下一次寫設定（任何一種修改，包括 `replace`）時拿掉。其他不認得的欄位照舊拒絕。讀取回應的 `settings` 原樣帶著 `partitions`；提醒只在分支的檢視（MCP `get_workspace_settings`、HTTP `GET …/workspace`）的 `warnings` 裡，讀變更集裡的設定（`get_change_set_workspace_settings`、HTTP `GET …/change-sets/:changeSetId/workspace`）沒有 `warnings`。記下最後一份有效設定（D225）時先拿掉它，所以之後拿掉相容時紀錄照樣有效（D481）。這是暫時的相容，記在 [plan/spec-migration-record](../../plan/spec-migration-record.md) §4.8（D477 (4)），`specdesk-spec` 拿掉 `partitions` 之後移除。2026-12-29 已移除：頂層的 `partitions` 和其他不認得的欄位一樣拒絕（`workspace.unknown_field`），`workspace.ignored_field` 拿掉；還帶著它的 Workspace 設定不合法，用變更集的 `replace` 修正；沒有可用的最後一份有效設定（D225）時只能直接在分支上改。
- 以下是原本的內容，留作紀錄：
  - ~~Partition 是核心概念，代表專案內的分割單位，例如前台、後台、後端，或 monorepo 的子套件。~~
  - ~~Workspace 初始化時自動建立 `default` Partition。~~
  - ~~每個 View 屬於一個 Partition。~~
  - ~~每個 Partition 最多指定一個 Design System（UI 模組啟用時）和一份字典（i18n 模組啟用時）；多個 Partition 可以整份共用同一個。~~
  - ~~Partition 有內部 ID，名稱可以隨時修改（D57）。~~
  - ~~〔共識：D213〕Workspace 至少要有一個 Partition；名稱在 Workspace 內不重複（先做 NFKC 正規化、不分大小寫，D238）；沒有任何內容引用時可以刪除（第 0 階段還沒有會引用 Partition 的內容）。~~ 名稱不重複的規則改用在應用（D475）。
  - ~~〔共識：D156〕交接可以用 Partition 當作範圍，展開方式見 [18](../domains/18-handoff.md) §2。~~

## 6. 初始化流程〔共識：D56〕

2026-11-20 起分成平台和專案兩段（D117）：平台第一次啟動只建立第一位平台管理員；下表是每個專案的流程，步驟 0 是專案的 G0（見 [29](29-platform-accounts.md) §6）。步驟 1–5 合起來的初始化變更集走一般的核准規則（D131）：建立者預設有「專案設定」職責，D23 預設允許核准自己的變更，所以一個人就能完成；建立者沒有點亮 Design System 或字典的權限時，步驟 4–5 由其他人另外開變更集處理。

| 步驟 | 內容 | 需要的模組 |
| --- | --- | --- |
| 0 | **專案的 G0**：repo 遠端和認證（D25、D117，見 [23](23-git-team-server.md)） | — |
| 1 | **Workspace 的底層設定**：允許的目標分支（D28）、能否核准自己的變更（D23）等政策 | 核心 |
| 2 | **啟用模組**：UI、i18n、API、測試案例（D46） | 核心 |
| 3 | ~~**定義 Partition**：自動建立 `default`，可以再新增~~（2026-12-19 由 D475 拿掉） | ~~核心~~ |
| 4 | **建立或匯入資源**：上傳 Design System 套件；建立字典，或從既有檔案匯入字典 | UI、i18n |
| 5 | ~~**指派**：每個 Partition 指定一個 Design System、一份字典~~ 2026-12-19 由 D475 修訂：Design System 和字典改由應用指定（[14](../domains/14-ui-spec.md) §2）；初始化變更集要不要建立應用，第 2 階段設計時定〔待討論〕 | UI、i18n |

- 步驟 1–5 合起來就是 Workspace 的第一個變更集，要核准並 merge。
- 每一步之後都可以回來調整。停用模組時資料保留但隱藏、唯讀（D82，見 [02](../02-domain-map.md)）。
- 步驟 4 的「匯入字典」是一次性的複製，匯入之後由 specdesk 管理（D45）；這和未來的外部唯讀來源（B13）不同。
- **配置不受 D9 限制**：Workspace 設定、模組~~、Partition 和指派~~（2026-12-19 由 D475 拿掉 Partition；應用的寫入算配置還是 UI 規格，第 2 階段設計時定〔待討論〕），可以由有「Workspace 配置：撰寫」權限的成員在 Workbench 完成，也可以由 Agent 透過 MCP 修改，都要經過核准和 merge（D122、D124）。規格內容仍然依照 D9，只由 Agent 撰寫。
- 現況〔實作：#287〕：初始化變更集寫入的設定只有步驟 1、2 的內容（分支、核准、個人 token 政策、只啟用核心），沒有 Partition（D475）。

## 7. 並行與一致性〔共識：D134〕

- 每個資源各自用 revision 做 CAS。
- 每個變更集在服務的 clone 裡有自己的 worktree（見 [23](23-git-team-server.md) §3）；同一個變更集內的並行寫入靠 revision CAS 處理。
- 跨資源寫入（例如草圖轉正、原子改名）走交易日誌，一次原子寫入；交易日誌放在服務的資料目錄（D115）。
- 鎖由服務內的應用層管理，不依賴資料庫專屬的機制（D120）；同一個目標分支上的 merge 一律排隊執行（D127）。
- **等待的順序和上限**〔共識：D544〕：取得鎖和佇列的順序固定，拿著右邊的不能等左邊的：變更集的鎖 → 目標分支的 merge 佇列 → 歸檔的物件 → fetch 佇列 → 寫入閘門 → git 鎖 → 儲存引擎的鎖。等一個鎖或佇列最多 5 分鐘（儲存引擎的鎖更短），超過就放棄、寫進日誌，回可以重試的 `persistence.busy`；放棄的工作之後不會再執行。封存和刪除專案等進行中的 fetch 和同步不設上限。
- **實例守衛**〔共識：D191〕：應用層鎖只在同一個程序內有效，所以服務啟動時獨占資料目錄，同一個資料目錄已經有實例在執行就拒絕啟動，程序結束時釋放。否則第二個實例會把第一個實例進行中的交易當成崩潰殘留而還原。資料庫裡也有一筆實例租約，擋住不同資料目錄的實例共用同一個資料庫（D194，見 [29](29-platform-accounts.md) §5）。
- 語意圖的完整性（關係合法、ID 唯一）在 validate 時檢查。

## 8. 共用資源：Asset〔共識：見各條〕

- **歸屬**〔共識：D31〕：Asset 由本章負責，是各區塊共用的資源，不另外開區塊。
- **誰會引用**〔共識：D153〕：想法的參考資料、草圖的手繪稿、View 裡的圖片、交接時列出的 Asset。
- **View 的現況截圖**〔共識：D137〕：View 可以選擇性引用實際產品的截圖，審查時和渲染證據並排對照，主要用在既有專案導入時確認現況規格和產品一致（見 [01](../01-lifecycle.md) §5）。不是必要條件，G1 不檢查；截圖由人或 Agent 自己上傳，產品改版後不會自動更新。自動比對列入 [backlog](../backlog.md)。
- **撰寫**〔共識：D154〕：沿用 uiux 的 Asset 撰寫工具，和其他寫入一樣落在變更集裡。
  - Asset 不另外設權限分類：有任何一個內容分類撰寫權限的人或 token，就能上傳和替換。
  - 人可以在 Workbench 上傳、替換、軟刪除 Asset，權限、大小上限和類型檢查和 MCP 相同〔共識：D251〕；改名（D57）和復原（D58）也一樣。上傳一定落在已經開著的變更集裡，不會自動建立〔推得：D251〕。
  - HTTP 上傳直接送原始位元組（`application/octet-stream`），不用 multipart：改變狀態的請求只收 `application/json`〔實作：uiux Rule 01a11485〕，用來擋跨站的簡單請求；只有 Asset 的上傳和替換兩條路由例外收 `application/octet-stream`，它不在 CORS safelist 裡，跨站送出一定要 preflight，所以防護不變〔推得：D251〕。
  - 同一個 ID 可以替換內容（沿用 uiux 的 `replaceAsset`），例如換掉 logo，所有引用它的畫面一起更新。
  - 替換後，引用它的資源算受影響（D147，見 [21](21-relations.md) §5），照影響確認串處理（[27](27-review.md) §3.1）；Asset 本身不另外套用核准規則。
- **沒有引用的 Asset**〔共識：D115〕：不自動清理。Workbench 列出沒有任何資源引用的 Asset，刪除走軟刪除（D58）；永久清除和其他資源一樣第一版不做（D97，見 [backlog](../backlog.md)）。
- **只改 Asset 的變更集**〔共識：D249〕：Asset 的檔案需要 0 位核准（N = 0），所以只上傳或替換 Asset 的變更集不必核准，但 merge 仍然要「merge 變更集」權限；引用 Asset 的節點照常需要核准。這是 [22](22-access-approval.md) §2.1「對不到分類的檔案沒有人能核准」的例外。
- **Asset 的大小和存放**〔共識：D249〕：Asset 是二進位檔，放在 Git 的 `assets/<id>/` 底下。單一檔案的大小上限是平台設定，超過時拒絕上傳；第一版不用 Git LFS。
  - Asset 的位元組要原樣進 Git〔推得：D249、D59〕：服務對 Workspace 關掉 Git 的換行和 filter 轉換（不受規格 repo 的 `.gitattributes` 影響），否則記下的 digest 對不上 Git 裡的內容。
  - merge 前的驗證（[22](22-access-approval.md) §3 的 schema）檢查 Asset 的中繼資料和內容一致〔推得：D249〕；合併變更集裡外部 commit 帶進來的 Asset 檔案同樣需要 0 位核准，由這個驗證擋下壞掉的 Asset。

## 9. 問題紀錄

1. ~~Workspace 資料夾的預設名稱~~：`.specdesk/`（D89）。理由：開頭的點延續 `.github/` 這類工具管理資料夾的慣例，降低手動修改的機率（D54）；頂層名稱留給人寫的內容（D70）；延續 uiux 的 `.uiux/`；CLI 不必指定 `--workspace` 就找得到。
2. ~~交易日誌和鎖要放在 Workspace 內，還是 `.git` 底下~~：都不是，放在服務的資料目錄（D115）。服務自己 clone repo（D25），營運用的資料不進 Git（D72）；放在 Workspace 裡有被 commit 的風險。
