# 已確認的決定

[← 索引](README.md)

依確認時間排序。每一條都附上所屬的章節。

## 2026-11-18（owner 在 Claude Code 對話中確認）

| # | 決定 | 章節 |
| --- | --- | --- |
| D1 | 合併成一套新工具，取代 uiux 和 spec-tool；不再分成兩個工具 | [26](cross-cutting/26-packaging-migration.md) |
| D2 | 新工具完成後，`@deviltea/uiux` 和 `@deviltea/spec-tool` 一起標註為已併入，並 archive | [26](cross-cutting/26-packaging-migration.md) |
| D3 | 新 repo 是 private，內容從 uiux 複製後修改 | [26](cross-cutting/26-packaging-migration.md) |
| D4 | 一個 Workspace、一套儲存引擎（沿用 uiux 的引擎） | [20](cross-cutting/20-storage-identity.md) |
| D5 | ~~語意檔案保留 Markdown + frontmatter 和 Gherkin；結構化資源用 pretty-printed JSON，拿掉 `-merge`~~（已由 D59 修訂） | [20](cross-cutting/20-storage-identity.md) |
| D6 | 結合 #491 精簡計畫：P1 已完成並帶入；P2–P8 都帶進新工具 | 各章 |
| D7 | 分階段順序：新 repo 加上 #491 P2–P4 → 語意、關聯、交接 → 草圖 → OpenAPI → 平台整合和 skills | [26](cross-cutting/26-packaging-migration.md) |
| D8 | 線框草圖是 Agent 快速畫的低保真草圖，用工具內建的通用草圖 widget（基於 widget-core） | [12](domains/12-wireframes.md) |
| D9 | 第一版和 uiux 一樣：人只透過留言給回饋，規格的撰寫只由 Agent 透過 MCP 進行 | [22](cross-cutting/22-access-approval.md) |
| D10 | 提供官方 Dockerfile 和 compose 範例 | [25](cross-cutting/25-deployment.md) |
| D11 | Skills 隨套件發布，同時透過 MCP 的 SEP-2640 提供 | [24](cross-cutting/24-mcp-skills.md) |
| D12 | ~~團隊伺服器採用 (a)：在工作分支累積變更，由 Workbench 執行「commit 並開 PR」~~（已由 D21、D22 修訂） | [23](cross-cutting/23-git-team-server.md) |
| D13 | 生命週期的方向：想法和 user story → 語意規格加線框草圖 → 建立 Design System（必要關卡）→ 正式 UI → 審查 → 交接 | [01](01-lifecycle.md) |
| D14 | Design System 包含 DESIGN.md、design tokens、widgets、主題和 viewport | [13](domains/13-design-system.md) |
| D15 | 不再自己實作 i18n 機制：widget 只帶 i18n key，翻譯由 renderer 選用的 i18n 框架處理 | [15](domains/15-i18n.md) |
| D16 | 產品和 repo 名稱是 **specdesk**；private repo `DevilTea/specdesk` | [26](cross-cutting/26-packaging-migration.md) |
| D17 | 從 uiux 複製時保留完整 Git 歷史；等到不再需要對照舊 commit 時，再決定要不要 squash 或改用其他方式整理 | [26](cross-cutting/26-packaging-migration.md) |
| D18 | specdesk 只提供 MCP 和 Workbench，本身不執行任何 AI Agent；每個 Agent 都是某個人擁有、由那個人指揮的 MCP client | [README](README.md)、[22](cross-cutting/22-access-approval.md) |

## 2026-11-19（owner 在 Claude Code 對話中確認）

| # | 決定 | 章節 |
| --- | --- | --- |
| D19 | 這個 repo 的討論文件和程式碼註解都用台灣繁體中文；只有直接給 Agent 讀的 skills 用英文；識別名稱維持英文 | [README](README.md) |
| D20 | Git 只是底層：人和 Agent 都不直接操作 Git，分支、commit、同步、merge、push 都由服務執行，人透過 Workbench、Agent 透過 MCP 觸發 | [23](cross-cutting/23-git-team-server.md) |
| D21 | 變更的單位是變更集，一個變更集對應一個分支；每個變更集有自己的目標分支（預設是預設分支），第一版就支援以 release 或 hotfix 分支為目標（預設目標改由 Workspace 設定，見 D83） | [23](cross-cutting/23-git-team-server.md) |
| D22 | merge 由 specdesk 執行，不交給 GitHub／GitLab 的 PR／MR；和平台之間只剩 push 和 fetch；用 audit log 和合併前的限制取代平台的審查流程。修訂 D12（核准和 merge 分成兩個動作，見 D124） | [22](cross-cutting/22-access-approval.md)、[23](cross-cutting/23-git-team-server.md) |
| D23 | 能不能核准自己的變更做成 Workspace 設定：預設允許，團隊可以改成「核准人必須不是作者」（作者改成依分類判斷，見 D178） | [22](cross-cutting/22-access-approval.md) |
| D24 | 伺服器的 bot 帳號必須被允許 push 到目標分支（包括繞過分支保護）；第一版不提供「開 PR 由平台 merge」的退回模式，所需權限寫進部署文件 | [23](cross-cutting/23-git-team-server.md)、[25](cross-cutting/25-deployment.md) |
| D25 | 服務設定（G0）是第一道必要關卡：設定 repo 遠端和認證，完成前其他功能都不能用；不論部署在本機或團隊伺服器，服務一律自己 clone，不使用開發者現有的 checkout（G0 改成每個專案建立時各自完成，見 D117） | [01](01-lifecycle.md)、[23](cross-cutting/23-git-team-server.md) |
| D26 | 本機的 bare repo 路徑或 `file://` URL 也可以當作遠端，給試用和自動化測試使用 | [23](cross-cutting/23-git-team-server.md) |
| D27 | 認證：specdesk 只需要一把 SSH 私鑰或一個 HTTPS token。SSH 私鑰可以由服務產生（建議），也可以匯入既有的私鑰（Workbench 要明確警告風險）；公鑰在平台上要註冊成 repo 的 deploy key、掛在某人的帳號或專用機器帳號上，由團隊決定，specdesk 不區分。本機部署另外可以直接使用主機的 Git 憑證。不做 GitHub App（認證改成每個專案一份、加密存在平台資料庫；GitHub App 從「不做」改列 backlog，見 D119、D120）（主機的 Git 憑證不使用，見 D171） | [23](cross-cutting/23-git-team-server.md) |
| D28 | 新增「允許的目標分支」設定，放在 Workspace 設定（擴充成兩種 merge 的允許方向，見 D83） | [23](cross-cutting/23-git-team-server.md) |
| D29 | 第一個 owner 沿用 uiux 的做法，由 CLI 建立（改成第一位平台管理員由 CLI 建立，見 D117） | [22](cross-cutting/22-access-approval.md) |
| D30 | Design System 套件是單檔封裝的套件，依 specdesk 制定的 export interface 對接；在 specdesk 之外產製，第一版由人手動上傳或由 Agent 透過 MCP 上傳；服務以內容 hash 當作內部版本識別；specdesk 只使用套件並提供內容瀏覽；套件的規格和產製方式要有說明文件和對應的 skill | [13](domains/13-design-system.md) |
| D31 | Asset 由 20 章負責，是各區塊共用的資源，不另外開區塊 | [20](cross-cutting/20-storage-identity.md) |
| D32 | 拆開原本的 17 章：Review 和決策紀錄改成跨區塊機制（27 章），渲染證據併入 14 正式 UI 規格 | [14](domains/14-ui-spec.md)、[27](cross-cutting/27-review.md) |
| D33 | Design System 套件就是完整的 Design System：widget、renderer、樣式、tokens、主題、viewport 定義和 DESIGN.md 都包在套件裡；specdesk 只讀取、驗證和瀏覽，不撰寫 Design System | [13](domains/13-design-system.md) |
| D34 | Design System 套件第一版就要包含：metadata、來源紀錄、widget catalog、widget／renderer／樣式、tokens 和主題、viewport 定義、DESIGN.md、套件自己的靜態資源、每個 widget 的範例設定、實作參照。草圖 widget 的對應建議、版面範本、widget 使用指南、第三方授權清單之後再加 | [13](domains/13-design-system.md) |
| D35 | 不放進 Design System 套件：View、Flow、語意規格；產品文案的字典；正式證據的渲染情境（由 Workspace 設定選用套件宣告的 viewport 和主題）（渲染情境改由各 Partition 選用，見 D52） | [13](domains/13-design-system.md) |
| D36 | 用語：不再用「kit」。概念叫 Design System，上傳的單檔叫 Design System 套件，以 hash 識別的版本叫 Design System 版本；只有引用 uiux 現況（例如 `.uiux/kit/`、Product Kit）時保留原名。D30、D33–D35 的文字已依此更新 | [13](domains/13-design-system.md) |
| D37 | ~~第一版一個 Workspace 同時只用一個 Design System，加上內建的草圖 widget~~（已由 D52 修訂） | [13](domains/13-design-system.md) |
| D38 | G1 的「可用」條件：目前使用的 Design System 版本通過 manifest 驗證，而且所有範例都能渲染（改成以 Partition 為單位，見 D52） | [01](01-lifecycle.md)、[13](domains/13-design-system.md) |
| D39 | 不再提供「複製元件到產品」的指令（uiux 的 `uiux components add`）；Developer Agent 依 Design System 套件的實作參照使用產品元件 | [13](domains/13-design-system.md) |
| D40 | 套件 manifest 裡的 tokens 用 W3C DTCG 2025.10 的 Format 和 Color 模組，主題用 Resolver 模組表達；套件內部怎麼使用 tokens 由套件自己決定 | [13](domains/13-design-system.md) |
| D41 | 套件用 npm 套件的 tarball 格式（`npm pack` 產生的 `.tgz`），`package.json` 的 `specdesk` 欄位指向靜態 manifest；伺服器讀取 manifest、tokens、DESIGN.md 和範例時不執行任何上傳的程式碼；export interface 以 uiux 的 Adapter Contract 修訂而來 | [13](domains/13-design-system.md) |
| D42 | 套件存進 Workspace（`design-systems/sha256/<hash>`），隨變更集 merge；Workspace 設定記錄目前使用的版本 hash，載入時驗證；working tree 只保留目前引用的版本，舊版本留在 Git 歷史；設定大小上限；第一版不用 Git LFS（「記錄目前版本」改由各 Design System 記錄、working tree 保留所有被引用的版本，見 D52） | [13](domains/13-design-system.md)、[20](cross-cutting/20-storage-identity.md) |
| D43 | ~~i18n 的資料模型只有 `Record<使用端, Record<locale, Record<key, text>>>`，存成 Workspace 的 `i18n/<使用端>/<locale>.json`，每個使用端宣告自己的 Locale 和預設 Locale，預設只有一個 `default` 使用端；key 和值都是不透明的字串，specdesk 不解析任何語法或註記；MCP 和對外 API 讀寫、匯出原始資料，格式轉換交給外部工具~~（已由 D53 修訂） | [15](domains/15-i18n.md) |
| D44 | 不內嵌 x18n；把它列為建議搭配的外部工具，在產品端使用 | [15](domains/15-i18n.md) |
| D45 | 第一階段的字典只有「由 specdesk 管理」一種；外部唯讀來源（例如公司自己的字串平台）記為未來議題 | [15](domains/15-i18n.md) |
| D46 | specdesk 分成核心和選配模組（UI、i18n、API、測試案例），在 Workspace 設定啟用；沒啟用的模組不顯示畫面、不列 MCP 工具、不進交接，相關關卡也不適用 | [02](02-domain-map.md) |
| D47 | 新增測試案例模組（選配），先開草案章節，細節之後討論（見 D90–D93） | [19](domains/19-test-cases.md) |
| D48 | renderer 回報 i18n 框架的 missing 事件，是 export interface 的選用能力 | [15](domains/15-i18n.md)、[13](domains/13-design-system.md) |
| D49 | 同時啟用 UI 和 i18n 模組時，正式 View 中 catalog 標示為 i18n 欄位的地方必須用 key；轉正時由 Agent 把文字抽成 key 並寫進字典 | [15](domains/15-i18n.md) |
| D50 | ~~使用端和字典一對一，沒有共用字典；使用端由 Workspace 設定定義；每個 View 屬於一個使用端，只能引用自己使用端字典裡的 key，違反時產生錯誤並列進 G2；交給 renderer 的只有 View 所屬使用端的字典；key 的引用不帶字典名稱~~（已由 D53 修訂） | [15](domains/15-i18n.md) |
| D51 | Partition 是核心概念，代表專案內的分割單位（例如前台、後台、後端，或 monorepo 的子套件）；Workspace 初始化時自動建立 `default` Partition；每個 View 屬於一個 Partition；每個 Partition 最多指定一個 Design System（UI 模組）和一份字典（i18n 模組），多個 Partition 可以整份共用同一個 | [20](cross-cutting/20-storage-identity.md)、[13](domains/13-design-system.md)、[15](domains/15-i18n.md) |
| D52 | Design System 是具名資源，有內部 ID，各自記錄目前使用的版本；一個 Workspace 可以有多個 Design System，內建草圖 widget 所有 Partition 都能用；G1 以 Partition 為單位：正式 View 只能用所屬 Partition 的 Design System 的 widget，該 Design System 的目前版本要通過 manifest 驗證、所有範例都能渲染；正式證據的渲染情境由各 Partition 選用；working tree 保留所有被引用的版本。修訂 D35、D37、D38、D42 | [13](domains/13-design-system.md) |
| D53 | 字典是具名資源，有內部 ID，Locale 設定在字典上；資料模型是 `Record<字典, Record<locale, Record<key, text>>>`，key 和值都是不透明的字串；View 只能引用所屬 Partition 字典裡的 key，違反時產生錯誤並列進 G2；交給 renderer 的只有那份字典；key 的引用不帶字典名稱。修訂 D43、D50 | [15](domains/15-i18n.md) |
| D54 | Workspace 的檔案配置是 specdesk 的內部格式，不要求人看得懂；人、Agent、產品程式碼都不直接讀寫這些檔案，對外介面只有 MCP 和 API | [20](cross-cutting/20-storage-identity.md)、[24](cross-cutting/24-mcp-skills.md) |
| D55 | MCP 和 API 可以輸出整包資料，也可以用參數限制輸出範圍 | [24](cross-cutting/24-mcp-skills.md) |
| D56 | 初始化流程：G0 服務設定 → Workspace 底層設定 → 啟用模組 → 定義 Partition（自動建立 `default`）→ 建立或匯入 Design System 和字典 → 指派給 Partition；G0 之後的步驟合起來是 Workspace 的第一個變更集。配置（Workspace 設定、模組、Partition 和指派）可以由 owner 在 Workbench 完成，也可以由 Agent 透過 MCP 修改，都要核准並 merge，不受 D9 限制（拆成平台和專案兩段，步驟 0 是專案的 G0，見 D117） | [20](cross-cutting/20-storage-identity.md)、[22](cross-cutting/22-access-approval.md) |
| D57 | specdesk 自己的資源（Partition、Design System、字典、View、Flow、語意節點、測試案例等）一律用 UUIDv7 內部 ID 建立關聯，顯示名稱可以隨時修改；名稱本身就是契約的識別（i18n key、Locale 標籤、Variant 名稱、Widget ID）保留名稱，只能透過原子的改名操作修改，同時更新所有內部引用；Design System 套件宣告的名稱靠切換版本時的影響分析處理（Variant 改用內部 ID，名稱可以自由修改，見 D108） | [20](cross-cutting/20-storage-identity.md) |
| D58 | 刪除一律是軟刪除：保留內部 ID 和基本資料；指向已刪除資源的引用產生警告，在交接範圍內則列為 G2 的阻擋條件；已刪除的資源預設不出現在列表和交接裡，錨定在它上面的 Review 仍然看得到；可以在變更集裡復原；永久清除列為待討論（第一版不做，見 D97） | [20](cross-cutting/20-storage-identity.md)、[21](cross-cutting/21-relations.md) |
| D59 | 所有資源（包括語意節點）都用 pretty-printed JSON 儲存；Gherkin 改成透過 API 匯出；原本 Markdown 內文的備註改成 `notes` 欄位。修訂 D5（服務同步仍以資源為單位判斷衝突，見 D176） | [11](domains/11-semantic-spec.md)、[20](cross-cutting/20-storage-identity.md) |
| D60 | release 凍結採用靜態快照：指令對指定的 ref 輸出單檔、唯讀的 HTML（語意規格、View 結構、Flow、字典、Design System 版本資訊、已定案的 Decision、當場渲染的正式證據截圖、內嵌的瀏覽介面、機器可讀的 JSON），可以用參數限制範圍，不嵌入 Design System 套件做即時渲染；由產品的 CI pipeline 保存；Workspace 記錄寫入它的 specdesk 版本，以便補產出；第一版不做向下相容的讀取、歷史模式和 release 之間的 diff；存取控制由 CI 和平台負責（保存改由規格 repo 的 CI 執行，見 D71） | [28](cross-cutting/28-release-snapshot.md) |
| D61 | 正式證據維持衍生資料，不進 Git；需要凍結時由快照指令當場渲染 | [28](cross-cutting/28-release-snapshot.md)、[14](domains/14-ui-spec.md) |
| D62 | schema 升級附上單向的升級程式，不保留舊格式的讀取能力；升級本身是一個變更集，要核准並 merge，適用任何分支（包括 release 分支）；specdesk 只寫入目前格式的 Workspace | [28](cross-cutting/28-release-snapshot.md) |
| D63 | 不使用 Proposal。草圖轉正是變更集裡的原子 MCP 操作，就地進行：換成所屬 Partition 的 Design System 的 widget（保留 Widget ID）、依 D49 抽出 i18n key、把 `stage` 改成 `formal`，在同一個交易裡完成；草圖板上沒被選中的版本軟刪除；想法轉成語意節點時，由 Agent 直接在變更集裡建立，用 `derivedFrom` 指向主題；不再限制只有人能把 `stage` 改成 `formal`，權威來自 merge。轉正的 edge case 之後整理（見 D94） | [12](domains/12-wireframes.md)、[22](cross-cutting/22-access-approval.md) |
| D64 | 主題是核心的獨立資源（想法簡述、user story 草稿、參考資料），不屬於任何 Partition，狀態只有進行中和已封存；草圖屬於 Partition，沒指定就屬於 `default`，轉正前可以改，轉正時使用那個 Partition 的 Design System 和字典 | [10](domains/10-ideas.md)、[12](domains/12-wireframes.md) |
| D65 | 待確認問題用錨定在主題上的 Review thread，不另外做問題清單 | [10](domains/10-ideas.md)、[27](cross-cutting/27-review.md) |
| D66 | Gherkin 步驟內部以 JSON 儲存，關鍵字欄位不帶語言；匯出時可以選擇關鍵字語言，預設英文；步驟文字不限語言 | [11](domains/11-semantic-spec.md) |
| D67 | 語意節點用一個原子的批次寫入工具，加上幾個聚焦的讀取工具 | [11](domains/11-semantic-spec.md)、[24](cross-cutting/24-mcp-skills.md) |
| D68 | 草圖支援 Variant | [12](domains/12-wireframes.md) |
| D69 | 語意節點的 `notes` 不屬於規格；來源用 `derivedFrom` 加上 Git 歷史，實作缺口用測試案例模組的覆蓋率表達（實作缺口改成不由 specdesk 追蹤，見 D90） | [11](domains/11-semantic-spec.md) |
| D70 | 規格放在專用的規格 repo，不含產品程式碼；repo 裡可以有人寫的文件、docker compose、script 等；Workspace 是 repo 裡的一個資料夾，路徑在 G0 指定、有預設名稱；specdesk 只寫入、只驗證 Workspace 資料夾，其他檔案由人用一般的 Git 流程維護（docker compose 改成跟著平台部署，不放在規格 repo，見 D117） | [20](cross-cutting/20-storage-identity.md)、[23](cross-cutting/23-git-team-server.md) |
| D71 | 規格 repo 有自己的 release tag，由有權限的人在 Workbench 建立，可以標註對應的產品版本；由規格 repo 的 CI 輸出快照（tag 可以建在任何長期分支上，見 D83） | [28](cross-cutting/28-release-snapshot.md) |
| D72 | 兩層儲存：Git 放規格內容和定案的協作紀錄；服務資料目錄裡的 SQLite 不進 Git、所有變更集的 worktree 共用，只能放可以重建的資料、營運用或機密的資料，以及進行中、之後會歸檔的協作狀態；資料目錄的位置依部署而定（整個平台共用一個資料庫，可以是 SQLite 或 PostgreSQL，見 D120） | [20](cross-cutting/20-storage-identity.md) |
| D73 | 進行中的 Review 留言串（`open`、`ready`）存在資料庫；resolve 或 dismiss 之後連同 Decision 歸檔進 Git；每則訊息記錄留言當下看到的版本；錨點用內部 ID | [27](cross-cutting/27-review.md) |
| D74 | 歸檔由服務定期自動 merge 到預設分支，這是 D22 唯一的例外：只限服務產生的歸檔變更集；只新增歸檔路徑下的檔案，不修改、不刪除；內容通過 schema 驗證；批次間隔可以在 Workspace 設定；和其他 merge 序列化；trailer 標明系統歸檔；單則訊息和每次歸檔都有大小上限（「預設分支」改成 Workspace 設定的歸檔分支，見 D83） | [27](cross-cutting/27-review.md)、[22](cross-cutting/22-access-approval.md)、[23](cross-cutting/23-git-team-server.md) |
| D75 | 歸檔前的等待時間內，留言可以修改或撤回；歸檔之後只能用一筆新的紀錄標記刪除，無法從 Git 歷史中抹除，Workbench 要讓使用者知道 | [27](cross-cutting/27-review.md) |
| D76 | Decision 是 resolve 留言串時的紀錄，跟著留言串歸檔，可以錨定在任何資源上；不再寫進 View Spec 的 `decisions` 欄位（修訂 #491 已接受的做法） | [27](cross-cutting/27-review.md)、[14](domains/14-ui-spec.md) |
| D77 | 新增變更集層級的審查錨點 `{changeSetId}` | [27](cross-cutting/27-review.md) |
| D78 | 交接不保留檔案形式的 bundle：API 可以一次輸出完整的 Implementation Context，MCP 維持分頁加上 `uri` 按需讀取 | [18](domains/18-handoff.md) |
| D79 | OpenAPI 第一版只做規格優先：在 specdesk 裡撰寫，只透過 MCP 寫入（JSON Patch 整批原子套用並帶 `expectedRevision`，另外提供整份取代），寫入時用成熟的函式庫驗證，以 JSON 儲存；`operationId` 屬於名稱就是契約的識別，透過原子改名同時更新所有 `invokes`、`governedBy` 關聯；產品透過 API 取得整份文件；程式碼優先的外部來源記為未來議題 | [16](domains/16-api-contract.md) |
| D80 | API 契約文件帶 `kind` 欄位，第一版只有 `openapi`；關聯用通用的寫法指向某份文件裡的某個 operation；未來可以加入 AsyncAPI、GraphQL SDL、protobuf | [16](domains/16-api-contract.md)、[21](cross-cutting/21-relations.md) |
| D81 | G1 是不變式：`stage: formal` 的 View 只能使用所屬 Partition 的 Design System 的 widget。變更集裡違反時寫入照樣進行，只產生診斷；merge 時必須沒有任何 G1 違反。切換 Design System 版本的變更集，要在同一個變更集裡修好受影響的正式 View 才能 merge，所以已 merge 的內容永遠符合 G1 | [01](01-lifecycle.md)、[13](domains/13-design-system.md)、[22](cross-cutting/22-access-approval.md) |
| D82 | 模組：初始化時只啟用核心，設定精靈提供常見組合（例如「有畫面的產品」是 UI 加 i18n，「library」是核心加 API）；模組之間沒有硬性依賴，只有部分規則需要兩個模組同時啟用才適用；停用模組是一次配置變更（D56），資料保留但隱藏、唯讀、不驗證、不列 MCP 工具，指向它的關聯保留並標示「模組已停用」，不算失效的關聯，重新啟用就恢復；清除停用模組的資料第一版不做 | [02](02-domain-map.md)、[20](cross-cutting/20-storage-identity.md) |
| D83 | specdesk 不預設分支模型。只有兩種分支：長期分支（團隊在設定裡登記的分支或樣式，內容都經過人核准）和變更集分支（服務管理）；兩種 merge：變更集 → 長期分支、長期分支 → 長期分支（分支合併）。Workspace 設定用樣式描述兩種 merge 允許的方向（擴充 D28）。分支合併由人執行，沿用核准並 merge 的權限，D23 不適用；merge 後的結果要通過全部驗證；有衝突時開合併變更集處理；一律產生 merge commit。另外：新變更集的預設目標分支由 Workspace 設定；變更集可以改目標分支；長期分支可以在 Workbench 建立，也可以在平台上建立；release tag 可以建在任何長期分支上；歸檔 merge 到 Workspace 設定的歸檔分支（預設是 repo 的預設分支），讀取已歸檔的留言一律讀歸檔分支的最新狀態（來源分支上的外部 commit 要另外核准，見 D180） | [23](cross-cutting/23-git-team-server.md)、[22](cross-cutting/22-access-approval.md)、[27](cross-cutting/27-review.md)、[28](cross-cutting/28-release-snapshot.md) |
| D84 | G2：正式交接讀取呼叫時指定的長期分支或 tag，沒有預設值；從變更集產生的交接是預覽，標明「未核准」。檢查項目只涵蓋已啟用的模組：沒有開著的阻擋性 Review；沒有失效的關聯或指向已軟刪除資源的關聯；正式證據是最新的；沒有違反 G1 的 View；正式 View 的 i18n 欄位都用 key 而且 key 在所屬 Partition 的字典裡；需求覆蓋（每條 Rule 都有 View 實現，或標示「不需要 UI」）；測試覆蓋是否阻擋由 Workspace 設定決定（測試覆蓋改成測試依據覆蓋，見 D90）。Implementation Context 一律可以產生並附上 `readiness`，有阻擋項目時拒絕正式交付的動作（例如 `prepare_work_items`）。「不需要 UI」是 Rule 上的欄位，由 Agent 設定，merge 時由人審查（D94 新增「範圍內的 Flow 只能連到正式 View」）（「阻擋性 Review」的定義見 D126） | [01](01-lifecycle.md)、[18](domains/18-handoff.md)、[11](domains/11-semantic-spec.md) |

## 2026-11-20（owner 在 Claude Code 對話中確認）

| # | 決定 | 章節 |
| --- | --- | --- |
| D85 | 名冊上只有人，第一版不做服務帳號。每位成員可以替自己建立多個 token，各自命名、可以個別撤銷；權限上限是擁有者目前的權限，建立時可以再縮小，每次請求重新計算，所以擁有者被拔除權限或被移除時，token 跟著失去。token 在建立時選類型，之後不能改：Agent token 強制扣掉「不能授予 Agent token 的權限」（核准並 merge、分支合併、resolve、dismiss、接受 `ready` 等）；個人 token 可以帶擁有者的全部權限，勾選這些權限時 Workbench 警告風險，交給 Agent 使用由使用者自行承擔。這些操作在 Workbench 和 API 開放，MCP 不提供。Workspace 設定可以禁止個人 token 帶這些權限，預設允許，關掉後既有 token 上的這些權限立即失效。歸屬：Agent token 記成「某人的 Agent」，個人 token 記成「某人本人，透過某個 token」；D23 判斷作者時，兩種 token 寫的內容都算擁有者寫的（token 只屬於一個專案、權限上限改成本人在該專案的職責，不能授予 Agent token 的權限改成各分類的核准和定案、merge、分支合併、建立 release tag、專案管理，見 D122、D123）（Agent token 可以限定職責，見 D179；token 帶到期日，見 D186） | [22](cross-cutting/22-access-approval.md) |
| D86 | 變更集 merge 時 squash 成一個 commit，一次核准對應一個 commit；每次寫入的細節留在服務的操作紀錄；分支合併仍然一律產生 merge commit（D83） | [23](cross-cutting/23-git-team-server.md) |
| D87 | 還沒 merge 的變更集備份到遠端：優先推到 `refs/specdesk/change-sets/<id>`，平台不接受時改用 `specdesk/<id>` 分支（由 G0 的寫入測試決定）；寫入後延遲 push，merge 或放棄後刪除；變更集的 ID、目標分支、建立者記在備份 commit 的 trailer；新的服務完成 G0 後可以從備份還原；開關屬於主機本地設定，預設開啟；資料庫不在這個備份裡，部署文件另外建議備份資料目錄（備份開關改成專案設定，存在平台資料庫，見 D117） | [23](cross-cutting/23-git-team-server.md)、[25](cross-cutting/25-deployment.md) |
| D88 | 名稱：CLI 指令是 `specdesk`，不提供簡寫；npm 套件發佈成沒有 scope 的 `specdesk`，`@deviltea/specdesk` 先不使用；容器映像是 `ghcr.io/deviltea/specdesk`；服務的資料目錄環境變數是 `SPECDESK_HOME`，MCP server 名稱是 `specdesk` | [26](cross-cutting/26-packaging-migration.md)、[25](cross-cutting/25-deployment.md) |
| D89 | Workspace 資料夾的預設名稱是 `.specdesk/`，G0 可以指定其他路徑；CLI 靠這個名稱找到 Workspace；規格 repo 的 docker compose 範本把服務的資料目錄命名為 `.specdesk-data/`，並加進 `.gitignore`（compose 範本改成跟著平台部署，見 D117） | [20](cross-cutting/20-storage-identity.md)、[25](cross-cutting/25-deployment.md) |
| D90 | specdesk 在測試上只提供測試依據（要測什麼、用什麼資料測），不做執行結果匯入、測試回合、手動執行紀錄、不穩定的測試和報告格式；D84 的測試覆蓋改成測試依據覆蓋（每條 Rule 都有 Scenario 示範或測試案例驗證；2026-12-03 依 D264 改成「至少有一個被接受的驗證依據」），是否阻擋仍由 Workspace 設定決定；D69 的實作缺口改成不由 specdesk 追蹤 | [19](domains/19-test-cases.md)、[01](01-lifecycle.md) |
| D91 | 範例資料是核心共用資源：具名的 JSON 資料集，有內部 ID，不屬於任何 Partition；可以被 Scenario、API operation（匯出 OpenAPI 時展開成 `examples`）、View 的 Variant、測試案例引用；啟用 API 模組時可以用 OpenAPI 的 schema 驗證；不做 mock server | [19](domains/19-test-cases.md)、[02](02-domain-map.md)、[21](cross-cutting/21-relations.md) |
| D92 | 測試案例是一串有順序的步驟，每個步驟指向 Flow 的步驟或轉場、API operation 或一段文字，加上 `verifies`、前置條件和範例資料；只引用 Scenario 和 Flow，不複製內容；由 Agent 撰寫（D9） | [19](domains/19-test-cases.md) |
| D93 | 測試依據沿用 Implementation Context 交付（`tests[]`、新增 `fixtures[]`），另外提供 MCP 工具 `get_test_basis(scope)` | [19](domains/19-test-cases.md)、[18](domains/18-handoff.md)、[24](cross-cutting/24-mcp-skills.md) |
| D94 | 草圖轉正的邊界情況：轉正操作只在資料完整性出問題時拒絕，不完整的部分只產生診斷、由 merge 時的 G1 擋下（沿用 D81）；每個草圖 widget 可以換成一個 widget（保留 ID）、換成一組子樹（根節點保留 ID）、刪除，或先不指定；Variant 的覆寫和轉場的事件對應在同一次呼叫裡提供；G2 新增「範圍內的 Flow 只能連到正式 View」；被刪除的 widget 上的留言串保留，錨點顯示「widget 已移除」；變更集轉正了某張草圖時，那張草圖上還開著的留言串擋 merge（只修改草圖不擋）；抽出的 key 已存在且文字不同時拒絕整個操作，文字相同時重用；Partition 沒有指定 Design System 時拒絕；從草圖切一部分變成新 View、退回草圖，第一版不做 | [12](domains/12-wireframes.md)、[01](01-lifecycle.md)、[27](cross-cutting/27-review.md) |
| D95 | 關聯：每個關聯存在來源資源上、用內部 ID 指向目標；關係種類固定而且少；反向關聯只靠衍生索引計算；有關聯不代表通過驗證；不假設一對一。區分「關聯」（跨區塊的語意宣告，參與覆蓋率和交接的展開）和「結構性引用」（資源內容的一部分，例如 Flow 步驟、測試案例的步驟、Partition 的指派、範例資料的引用），兩者都用內部 ID、都檢查目標、都進衍生索引。關係詞彙固定為九種：`motivates`、`demonstrates`、`constrains`、`realizes`、`illustrates`、`invokes`、`governedBy`、`derivedFrom`（目標包括主題、草圖、View）、`verifies`。影響分析納入 Design System 的變更和結構性引用 | [21](cross-cutting/21-relations.md) |
| D96 | 第一版只提供含 Chromium 和 Playwright 的完整映像；不含 Chromium 的精簡映像列入 backlog | [25](cross-cutting/25-deployment.md)、[backlog](backlog.md) |
| D97 | 第一版不做已軟刪除資源的永久清除，列入 backlog；之後要做時由人在變更集裡明確執行，並保留只有 ID 和「已清除」標記的墓碑 | [20](cross-cutting/20-storage-identity.md)、[backlog](backlog.md) |
| D98 | 快照不設硬上限，輸出時顯示大小並在超過門檻時警告，門檻在實作時決定；截圖預設 WebP，可以選 PNG；快照輸出也提供成 API，Workbench 的 tag 頁面可以手動下載，在背景產生、下載後不保存、同時產生的數量有上限；文件提供 GitHub Actions 和 GitLab CI 的範例設定，不做 reusable action | [28](cross-cutting/28-release-snapshot.md) |
| D99 | 歸檔預設每天在離峰時段執行一次，沒有東西時跳過；resolve 之後等待 24 小時才歸檔；超過單次上限就拆成多個 commit；三者都可以在 Workspace 設定調整 | [27](cross-cutting/27-review.md) |
| D100 | 所有「第一版不做」的項目集中記錄在 backlog，每項註明來源決策；之後新的延後項目也要加進去 | [backlog](backlog.md) |
| D101 | Design System 套件程式碼視為不可信：伺服器只讀靜態 manifest，不在 Node 裡載入套件，解開 tarball 時不執行 npm 腳本並檢查路徑和大小；瀏覽器端在同一個主機上用 opaque origin 隔離（iframe `sandbox="allow-scripts"`，預覽文件的回應也帶 `Content-Security-Policy: sandbox allow-scripts`）；CSP 只允許從預覽資源路徑載入，`connect-src 'none'`；預覽資源用短期的預覽憑證取得，不靠 cookie，API 拒絕 `Origin: null`；訊息通道檢查來源、格式和大小；伺服器端渲染在無憑證、只放行預覽資源的獨立 browser context 裡進行；只交給 renderer 渲染需要的最少資料，iframe 自己導覽到外部的殘餘風險寫進文件；專用的預覽主機名稱列入 backlog | [13](domains/13-design-system.md)、[backlog](backlog.md) |
| D102 | 交給 renderer 的是所屬 Partition 字典的所有 Locale，加上目前的 Locale 和預設 Locale（`{ locale, defaultLocale, messages }`），退回策略由 renderer 的 i18n 框架處理 | [15](domains/15-i18n.md) |
| D103 | 歸屬原則：每件事只寫一次，依四個層級判斷由誰負責。不論畫面怎麼呈現都必須成立的行為是 Rule；跨多個 View 的產品 UI 要求（例如版面規則）也是 Rule，放在講 UI 的 Feature；整套視覺系統的政策（字級、色彩語意、對比、觸控目標等）放在 Design System 的 DESIGN.md；某種 widget 共通的語意放在 Design System 的 widget catalog；只屬於某個 View 的呈現才寫在 View。有 Rule 時 View 只用 `realizes` 引用，不用文字重寫 | [14](domains/14-ui-spec.md)、[11](domains/11-semantic-spec.md)、[13](domains/13-design-system.md) |
| D104 | View Spec 的新結構：`purpose`（一段畫面範圍的說明）；`realizes`（關聯，可以限定在某些 Variant 或 widget）；`behaviors[]`（只屬於這個 View 的呈現斷言，一條只講一件事，帶 `aspect`（`interaction`、`accessibility`、`layout`），可以指向相關的 widget 和 Variant，可以用 `elaborates` 指向它補充說明的、已經 `realizes` 的 Rule）；`notes`（建模說明，比照 D69 不屬於規格、不進交接）。Variant 新增 `description`，資料引用範例資料（D91）。移除 `intent`、`entryConditions`、`interactionRules`、`constraints`、`accessibility`、`references`、`requirements`、`decisions` | [14](domains/14-ui-spec.md)、[21](cross-cutting/21-relations.md)、[18](domains/18-handoff.md) |
| D105 | 畫面之間的導覽是結構性引用：View 裡某個 widget 的事件指向目標 View 或 Variant，寫法和 Flow 的轉場一樣，「從哪裡打開」由衍生索引反查，不新增關係詞彙。widget 是 specdesk UI 裡的最小單位，內部細節無法直接引用：複合 widget（例如帶有操作按鈕的表格）必須在 widget catalog 為每個需要被引用的內部互動宣告事件和 payload，Flow 的轉場、導覽和 `behaviors` 只能引用 catalog 宣告過的事件，寫入時驗證。依 payload 條件分流的轉場列入 backlog | [14](domains/14-ui-spec.md)、[13](domains/13-design-system.md)、[21](cross-cutting/21-relations.md)、[backlog](backlog.md) |
| D106 | View 的切法：一個 View 是一個可以獨立到達的頁面或畫面，通常對應產品的一個路由或頂層畫面；對話框、側欄、選單、提示、局部的載入中或錯誤狀態，都屬於它們出現在其上的 View，用 Variant 表達；在很多地方出現又自成一體的畫面（例如全域的指令面板）可以是獨立的 View。這是撰寫指引，寫進 skill，不強制 | [14](domains/14-ui-spec.md) |
| D107 | IR 的根節點固定是 specdesk 內建的 `View` widget，iframe 掛載的就是它：接收渲染情境（viewport、主題、Locale、所屬 Partition 的字典），套用 Variant 的狀態，把 widget 事件轉給 specdesk（導覽、Flow 轉場、Review 釘選位置）。切換 Variant、Locale、viewport、主題都透過訊息通道傳送，不重新載入 iframe 文件（沿用 uiux）。Design System 套件只透過 export interface 提供根層級的樣式，取代 Adapter 提供的 RootShell。View 嵌入另一個 View 列入 backlog | [14](domains/14-ui-spec.md)、[13](domains/13-design-system.md)、[backlog](backlog.md) |
| D108 | Variant 是可以繼承的樹：每個 Variant 有內部 ID、在兄弟節點間唯一的名稱（CLI 等用路徑表示）、`description`、只寫和父節點不同的狀態差異、可以繼承也可以換掉的範例資料、`capture` 旗標（要不要擷取正式證據，預設要）；實際狀態是從根節點一路合併下來的結果；根節點就是 View 的預設狀態，沒有狀態差異的節點只用來分組；只支援單一父節點。Flow、證據、Review 錨點用 ID 引用 Variant（修訂 D57）；同一個 View 裡的狀態轉換就是指向同 View 另一個 Variant 的導覽（D105）；Review 錨點可以帶 Variant ID | [14](domains/14-ui-spec.md)、[20](cross-cutting/20-storage-identity.md)、[27](cross-cutting/27-review.md) |
| D109 | 生命週期的階段（0–6，新增 2c 其他規格）和關卡（G0、G1、核准並 merge、G2、轉正）維持現有架構，01 的文字依 D1–D108 更新 | [01](01-lifecycle.md) |
| D110 | 引用和關聯的目標根本不存在（解析不到任何資源，屬於資料損壞）時擋 merge，也擋 G2；目標已被軟刪除時，merge 只警告，在交接範圍內才讓 G2 不通過（D58）；兩種情況都不擋寫入 | [22](cross-cutting/22-access-approval.md)、[21](cross-cutting/21-relations.md)、[20](cross-cutting/20-storage-identity.md) |
| D111 | 實作分成七個階段：0 基礎（儲存引擎、G0、變更集、核准並 merge、分支模型、名冊和 token、模組啟用機制、MCP 和 Workbench 骨架、完整映像）；1 語意規格和共用機制（語意模型、關聯、衍生索引、Impact、主題、Review、範例資料、Asset、交接核心和 G2 框架）；2 UI 模組（Design System、Partition、i18n、View、Variant 樹、Flow、證據、G1）；3 草圖和轉正；4 API 模組；5 測試案例模組；6 交付和發佈（`prepare_work_items`、skills 發佈、release 快照、schema 升級、archive 舊套件）。3、4、5 互不依賴，可以對調；交接欄位、G2 檢查和 skill 內容隨各模組一起加入；每個階段開工前，先確認相關章節裡的〔草案〕段落 | [26](cross-cutting/26-packaging-migration.md) |
| D112 | schema 升級機制（D62）在第 6 階段、第一次公開發佈之前完成；在那之前 schemaVersion 維持 1，格式改變時重跑轉換腳本、重建 dogfood 資料，不提供升級程式（不做轉換腳本，改成由 Agent 或一次性的腳本調整 specdesk 自己的規格，見 D162） | [26](cross-cutting/26-packaging-migration.md)、[28](cross-cutting/28-release-snapshot.md) |
| D113 | spec-tool 的測試和 fixture 搬來當語意模型的回歸基準，在第 1 階段進行 | [26](cross-cutting/26-packaging-migration.md) |
| D114 | 第一版不做，列入 backlog：證據擴充到語意規格（例如擷取 Scenario 對應的 Flow）；範例資料互相引用（第一版每份資料集各自獨立）；多語系的範例資料（第一版的範例資料不分語系） | [14](domains/14-ui-spec.md)、[19](domains/19-test-cases.md)、[backlog](backlog.md) |
| D115 | 交易日誌和鎖放在服務的資料目錄，不放在 Workspace 裡，也不放在 `.git` 底下（由 D25、D72 推導）；沒有引用的 Asset 不自動清理，刪除走軟刪除，永久清除併入 D97 的 backlog 項目 | [20](cross-cutting/20-storage-identity.md) |
| D116 | 剩下小題的決定時機：合併前限制的完整清單和 trailer 格式在第 0 階段開工前決定；Design System 套件的 manifest schema 在第 2 階段開工前決定，大小上限的數值在實作時決定；OpenAPI 函式庫在第 4 階段實作時決定；各階段的 Workbench 畫面在各區塊做 UI 時決定（語意規格的畫面提前決定，見 D142）；key 層級的說明和字數上限已在 backlog | [26](cross-cutting/26-packaging-migration.md) |
| D117 | 改成一個平台集中管理多個專案：層級只有平台和專案（中間層列入 backlog）；一個專案對應一個規格 repo 和一個 Workspace；MCP 和 API 端點依專案區分；平台角色是平台管理員和一般使用者，建立專案的權限由平台設定決定；平台管理員不自動看到專案內容，可以把自己或別人加進專案並給予「專案管理」，記進 audit log；第一位平台管理員由 CLI 建立；G0 改成每個專案建立時各自完成，建立者自動得到「專案管理」；compose 跟著平台部署；停用帳號時所有專案的成員關係、session 和 token 一起失效 | [29](cross-cutting/29-platform-accounts.md)、[22](cross-cutting/22-access-approval.md)、[23](cross-cutting/23-git-team-server.md)、[25](cross-cutting/25-deployment.md) |
| D118 | 帳號和登入方式分開：帳號有內部 ID，外部身分用「提供者加 subject」連結；session 和 token 由平台自己發；提供者分成輸入帳號密碼（本機、LDAP bind）和轉址（OIDC）兩類，可以同時啟用多種；第一版只有本機帳號密碼，管理員產生一次性設定連結、使用者自己設定密碼，argon2id，登入頻率限制；MFA、MCP 的 OAuth 授權、OIDC groups 對應、SCIM、閒置停用 token 列入 backlog | [29](cross-cutting/29-platform-accounts.md) |
| D119 | GitHub／GitLab 只當規格 repo 的存放區和 release 快照的 CI（由 tag push 觸發，快照存成 Release asset）；憑證維持 specdesk 產生的 SSH 金鑰（建議）和 HTTPS token 兩種，每個專案一份；部署文件寫各平台建議的設定（GitHub：deploy key 加上 ruleset bypass；GitLab 自架版：project access token 或 service account 建立的 deploy key；gitlab.com Free：service account 建立的 deploy key）；HTTPS token 的到期日由人填入並提醒；認證失敗時專案顯示「認證失效」並暫停寫入；GitHub App 列入 backlog；自訂 ref、classic 分支保護、ruleset 選項、tag 觸發 CI、GitLab bot 推送名單在第 0 階段實測 | [23](cross-cutting/23-git-team-server.md)、[28](cross-cutting/28-release-snapshot.md) |
| D120 | 資料庫第一版同時支援 SQLite 和 PostgreSQL，用環境變數選擇，預設 SQLite；只用共通的 SQL，資料庫 schema migration 在 CI 兩邊都跑；鎖由應用層管理；整個平台共用一個資料庫；Git 認證加密後存在資料庫；仍然是單一實例，高可用列入 backlog | [29](cross-cutting/29-platform-accounts.md)、[20](cross-cutting/20-storage-identity.md)、[25](cross-cutting/25-deployment.md) |
| D121 | 平台設定第一版全部用環境變數：啟動和基礎設施、機密（支援 `_FILE`）、登入方式、很少變動的政策；帳號、專案、成員、職責、token 是資料，存在資料庫；Workbench 唯讀顯示目前生效的設定；在 Workbench 修改平台設定列入 backlog | [29](cross-cutting/29-platform-accounts.md) |
| D122 | 職責取代 #491 P2 的四種固定角色：權限是「內容分類 × 動作（撰寫、核准、定案）」，加上流程類權限（merge 變更集、分支合併、建立 release tag、正式交付）和不含內容權限的「專案管理」；所有成員都能讀取、留言、resolve 自己開的留言串；職責是一組權限，每個專案自訂，成員可以同時擁有多個，實際權限是聯集；職責可以附上給 Agent 的撰寫指引；平台提供 PM、UX、前端、後端、QA、Release 負責人、專案管理範本（前端和後端都有 API 契約的撰寫權限）；每個專案至少一位專案管理；職責存在平台資料庫；第一版不做職責的範圍限制（目標分支、Partition），列入 backlog（UX、後端、QA 模板調整見 D139、D146） | [22](cross-cutting/22-access-approval.md)、[24](cross-cutting/24-mcp-skills.md) |
| D123 | 一個 token 只屬於一個專案，在專案的設定頁建立；權限上限是本人在這個專案目前的職責，每次請求重新計算；Agent token 從本人的職責裡選，強制扣掉不能授予 Agent token 的權限 | [22](cross-cutting/22-access-approval.md) |
| D124 | 核准和 merge 分成兩個動作：核准規則寫在 Workspace 設定，每個分類可以列出多個條件（「N 位有這個分類核准權限的人」或「有某個職責的 N 位」），預設每個被改到的分類需要 1 位，設成 0 就不需要；規則用職責的內部 ID 引用；D23 套用在每次核准上；核准後又寫入時，核准全部作廢；規則滿足後由有「merge 變更集」權限的人執行 merge；所有核准人寫進 trailer。修訂 D22（主題和草圖的預設改成 0，見 D143）（解析不到的職責條件改成依分類核准權限計算，見 D173）（以職責身分核准和計數規則，見 D177） | [22](cross-cutting/22-access-approval.md)、[23](cross-cutting/23-git-team-server.md) |
| D125 | 人開的留言串，發起人可以自己 resolve（例如問題得到解答之後）；dismiss 和記錄 Decision 仍然需要「定案」權限；Agent 開的留言串不適用（影響確認串不適用，見 D148） | [27](cross-cutting/27-review.md)、[22](cross-cutting/22-access-approval.md) |
| D126 | 阻擋性是留言串的屬性：人開的預設是阻擋性，可以改成「只是建議」；Agent 開的不是阻擋性。擋 merge 的只有屬於這個變更集的阻擋性留言串（在變更集的版本上開的，或錨定在 `{changeSetId}`），加上被轉正的草圖上的留言串（D94），`open` 和 `ready` 都擋；長期分支內容上的留言串不擋 merge，改成擋 G2（交接範圍內的）（影響確認串一律是阻擋性，見 D148） | [27](cross-cutting/27-review.md)、[22](cross-cutting/22-access-approval.md)、[01](01-lifecycle.md) |
| D127 | 合併前限制的完整清單，分成變更集、分支合併、合併變更集、系統歸檔四種 merge：權限、核准規則、核准後沒有新寫入、merge 方向、同步和衝突、merge 之後結果的完整驗證、軟刪除引用只警告、阻擋性留言串、只改 Workspace 資料夾、變更集不是空的、專案狀態正常、目標分支的 schema 版本；同一個目標分支的 merge 排隊執行；每項檢查回傳診斷碼 | [22](cross-cutting/22-access-approval.md)、[23](cross-cutting/23-git-team-server.md) |
| D128 | trailer 格式：`Specdesk-` 前綴加上 `Specdesk-Format: 1`；`Specdesk-Kind` 分成 `change-set`、`branch-merge`、`merge-change-set`、`archive`、`change-set-backup`；欄位有 `Change-Set`、`Target`、`Source`、`Author`、`Approved-By … for <分類>`、`Merged-By`、`Created-By`；留言的人不寫進 trailer；commit 標題是變更集的標題，開變更集時必填；Git author 和 committer 維持 bot 身分（`Approved-By` 加上 `as <職責>`，見 D177；備份 trailer 補欄位，見 D184） | [22](cross-cutting/22-access-approval.md)、[23](cross-cutting/23-git-team-server.md) |
| D129 | trailer 裡的身分寫成「顯示名稱 `<account:內部 ID>`」，透過 token 時加上 `via agent-token:ID` 或 `via personal-token:ID`；不寫 email 和 token 名稱；名稱會永久留在 Git 歷史裡 | [22](cross-cutting/22-access-approval.md) |
| D130 | 內容分類的 ID 固定為 `topic`、`semantic`、`sketch`、`ui`、`design-system`、`dictionary`、`api`、`test`、`fixture`、`config`；權限 key 寫成 `<分類 ID>.<動作>`，動作是 `write`、`approve`、`finalize` | [22](cross-cutting/22-access-approval.md) |

## 2026-11-21（owner 在 Claude Code 對話中確認）

| # | 決定 | 章節 |
| --- | --- | --- |
| D131 | 建立專案時，建立者預設得到「專案管理」和「專案設定」（`config.write`、`config.approve`、merge 變更集）兩個職責，可以在精靈裡取消或改指派給別人；初始化變更集走一般的核准規則，D23 預設允許核准自己的變更，不需要特例 | [29](cross-cutting/29-platform-accounts.md)、[22](cross-cutting/22-access-approval.md)、[20](cross-cutting/20-storage-identity.md) |
| D132 | 變更集的狀態：開啟 → 已 merge／已放棄，加上草稿旗標取代「送審」；標成「可以審查」後才能核准，之後寫入不回到草稿但核准作廢；有任何分類撰寫權限的人或 token 可以開變更集；建立者或有 merge 權限的人可以放棄，放棄後刪除遠端備份（merge 前必須不是草稿，見 D145） | [23](cross-cutting/23-git-team-server.md) |
| D133 | 同步時沒有衝突的變更照常帶過去，不讓核准作廢；只有衝突的資源標成「衝突中」並以目標分支的版本為基礎重新撰寫，其他資源照常可寫；衝突解完前不能 merge；解決衝突算寫入，核准作廢 | [23](cross-cutting/23-git-team-server.md) |
| D134 | 第 0 階段相關草案依既有決定修正：檔案配置拿掉 `artifacts/`（證據快取放資料目錄，D61）；跨程序鎖改成服務內的應用層鎖；UUIDv7 配發和舊 v4 ID 有效轉成共識（v4 ID 這一點因為 D162 不轉換資料而拿掉，見 D165）；並行與一致性補上 worktree、交易日誌位置、merge 排隊並轉成共識；23 的資料目錄遺失情境、25 的平台權限設定、備份、網路設定依 D119–D121 更新 | [20](cross-cutting/20-storage-identity.md)、[23](cross-cutting/23-git-team-server.md)、[25](cross-cutting/25-deployment.md) |

## 2026-11-23（owner 在 Claude Code 對話中確認）

| # | 決定 | 章節 |
| --- | --- | --- |
| D135 | 第 0 階段相關的其餘草案轉成共識：23 §2 專案的 G0、§3 變更集、§4 同步與衝突、§5 核准與 merge、§6 團隊常見情境，22 §2 核准的位置，25 §2 部署要點；段落內個別標成〔推論〕或待實測的項目維持原狀 | [23](cross-cutting/23-git-team-server.md)、[22](cross-cutting/22-access-approval.md)、[25](cross-cutting/25-deployment.md) |
| D136 | 專案可以封存和刪除：封存由專案管理或平台管理員執行、可以解除，專案變成唯讀、停止 fetch、凍結變更集、立刻歸檔已定案的留言串；刪除只限平台管理員、只能刪已封存的專案、要輸入名稱確認、不能復原，刪除平台上的專案資料、資料目錄、認證，盡量刪除遠端備份 ref，遠端規格 repo 不動；不設寬限期；封存和刪除記在平台層級的 audit log；同一個 repo 不能同時被兩個未刪除的專案綁定 | [29](cross-cutting/29-platform-accounts.md)、[23](cross-cutting/23-git-team-server.md) |

## 2026-11-24（owner 在 Claude Code 對話中確認）

| # | 決定 | 章節 |
| --- | --- | --- |
| D137 | 既有專案導入不設特別模式，沿用建立專案、初始化變更集、分批變更集的一般流程：現況規格不需要主題（D63 的 `derivedFrom` 只用在想法轉成語意節點時）；既有 OpenAPI 用整份取代寫入（D79）；核准負擔由 D124 的預設規則和 D23 處理，團隊規則較嚴時可以暫時用設定變更集放寬。View 可以選擇性引用實際產品的截圖（Asset），審查時和渲染證據並排對照，不是必要條件；截圖由人或 Agent 自己上傳，不會自動更新；自動比對列入 backlog | [01](01-lifecycle.md)、[20](cross-cutting/20-storage-identity.md) |
| D138 | 規格分成明確的層：0 意圖（主題）、1 行為（語意規格）、2 介面（UI、API、文案）、基礎（Design System）、共用（範例資料）、3 驗證依據（測試案例），加上 specdesk 計算的衍生資料；每層寫明負責什麼、不寫什麼、預設由哪些職責撰寫和核准 | [02](02-domain-map.md) |
| D139 | 職責模板調整，讓模板和「關聯存在來源資源上」（D95）一致：UX 加上 `semantic.write`（撰寫跨 View 的 UI 層級 Rule，D103）和 `design-system.approve`；後端加上 `semantic.write`（在 Rule、Clause 上寫 `governedBy`）；語意規格的核准仍然只在 PM 模板（修訂 D122 的模板） | [22](cross-cutting/22-access-approval.md)、[02](02-domain-map.md) |
| D140 | 三種描述步驟的資源分工：Scenario 寫規則在什麼情境下成立，和介面無關；Flow 寫在畫面上怎麼走，用 `illustrates` 對應 Scenario；測試案例只在需要把 Flow、API 和文字步驟串起來時建立，只引用不複製（D92） | [02](02-domain-map.md)、[19](domains/19-test-cases.md) |
| D141 | Contract 的使用時機：HTTP 介面一律寫在 OpenAPI；Contract 只用在 OpenAPI 表達不了的外部契約（CLI、檔案格式、SDK 介面、事件等）；Clause 寫 schema 表達不了的行為約束，HTTP 相關的用 `governedBy` 指向 operation（2026-12-03 併進 D260 的統一規則：另外可以用在同時適用於多個 Feature 的義務） | [11](domains/11-semantic-spec.md)、[16](domains/16-api-contract.md) |
| D142 | 語意規格的畫面提前決定（不等 D116）：大綱樹、追溯矩陣（每條 Rule 一列，欄位是 Scenario、實現它的 UI、約束它的 API、驗證它的測試案例，資料來自關聯和 D84 的覆蓋計算）、以一個節點為中心的局部關聯圖，不做全域關聯圖。其他層的方向：OpenAPI 用現成的文件渲染器；字典用 key × Locale 表格；範例資料顯示 JSON 和被誰引用；測試案例顯示步驟清單並連到引用的資源；細節仍在各區塊做 UI 時決定 | [11](domains/11-semantic-spec.md)、[02](02-domain-map.md) |
| D143 | 主題（`topic`）和草圖（`sketch`）的核准規則預設是 0，團隊可以調高；merge 仍然需要「merge 變更集」權限，其他合併前限制照常適用；草圖轉正會改到正式 UI，照正式 UI 的規則核准（修訂 D124 的預設） | [22](cross-cutting/22-access-approval.md)、[02](02-domain-map.md) |
| D144 | 撰寫指引：主題要拆成多個變更集，或想先保留下來時，先開一個只含主題的變更集 merge 掉，之後各變更集再用 `derivedFrom` 指向它；避免主題跟著被放棄的變更集一起刪除。寫進 skill | [10](domains/10-ideas.md)、[23](cross-cutting/23-git-team-server.md) |
| D145 | 合併前限制加上「變更集不是草稿」：變更集和合併變更集都要先標成「可以審查」才能 merge，不再只靠「核准只能在可以審查之後給」間接限制 | [22](cross-cutting/22-access-approval.md)、[23](cross-cutting/23-git-team-server.md) |
| D146 | QA 模板加上 `semantic.write`，用來補 Scenario（D140：只驗證規則邏輯時直接用 Scenario）；語意規格的核准仍然只在 PM 模板 | [22](cross-cutting/22-access-approval.md)、[02](02-domain-map.md) |
| D147 | Impact 的範圍：引用被改資源的一方受影響（關聯和結構性引用都算），`governedBy` 兩個方向都算；`derivedFrom` 不算；主題和草圖不算受影響；只改 `notes` 不讓引用方受影響（2026-12-03 補上只改順序，D254，和只改 `derivedFrom`，D271），其他任何修改都算，不讓改動者宣告「不影響下游」。變更集撰寫期間，Workbench 的變更集頁和 MCP 都能隨時查詢目前的 Impact；skill 教 Agent 改上游前先查 Impact | [21](cross-cutting/21-relations.md) |
| D148 | 影響確認串：錨定在變更集上，每個受影響的分類一串，系統帶入受影響資源清單，也顯示在每個受影響資源上；系統自動 mention 有該分類「定案」權限的職責，改動者可以再加；人和 Agent 都能開，一律是阻擋性（D126 的例外）；有受影響分類「定案」權限的一位 resolve 或 dismiss 即可，代表已經知道，不論有沒有修改；D125 不適用；改動者本人確認算不算照 D23 的設定；resolve 之後再寫入，已確認的仍然有效，只有新出現、還沒涵蓋的受影響資源要補確認（確認結果改成兩種、不能 dismiss，見 D151；再寫入的規則見 D152） | [27](cross-cutting/27-review.md)、[22](cross-cutting/22-access-approval.md) |
| D149 | 合併前限制新增：Impact 裡每個受影響資源，要嘛這個變更集也改到它（照核准規則），要嘛列在已 resolve 或 dismiss 的影響確認串裡（改成只有 resolve，見 D151）；某個受影響分類沒有任何成員有定案權限時擋 merge，Workbench 提示專案管理者補上職責；分支合併不檢查，合併變更集只看重新撰寫的資源 | [22](cross-cutting/22-access-approval.md) |
| D150 | 留言可以 mention 成員或職責，mention 職責時通知所有擁有它的成員；第一版的通知只有 Workbench 收件匣和未讀數量；Email、webhook、Slack 等管道列入 backlog | [27](cross-cutting/27-review.md) |
| D151 | 影響確認串的確認只有兩種結果：「已知道，沒有影響」「已知道，已調整完畢」，沒有「需要改但還沒改」就 resolve 的情況。調整只能在同一個變更集裡完成（上游還沒 merge，變更集不能疊加），下游的人讓自己的 Agent 寫進這個變更集；結果不讓人選，由系統依實際修改判斷：這個變更集裡改過的受影響資源記為已調整，其餘記為沒有影響，確認的人看過清單後送出；影響確認串不能 dismiss（修訂 D148、D149） | [27](cross-cutting/27-review.md)、[22](cross-cutting/22-access-approval.md) |
| D152 | 確認之後，造成影響的上游資源在同一個變更集裡又被修改（只改 `notes` 不算）時，系統自動開一串新的影響確認串，只列出受這次修改影響的資源，寫明「上游的哪個資源在上次確認之後又被修改」，附上自上次確認以來的差異和舊確認串的連結，並通知上次確認的人和該分類的職責；舊確認串維持已 resolve，但對這些資源的確認在 Workbench 標示「已被之後的修改取代」，merge 前只看最新的確認；改到其他資源時，已做的確認維持有效（修訂 D148 的再寫入規則） | [27](cross-cutting/27-review.md) |
| D153 | 第 1 階段相關的草案轉成共識：11 §3 不沿用的部分、§4 生命週期；20 §2 檔案配置（方向，檔名細節在實作時決定）；27 §3 錨點和草圖留言的兩種狀態；10 §2 主題的內容（補上標題，草圖用 `derivedFrom` 指向主題，草圖板依此反查）；02 §2 總覽（生命週期欄和 11 §4 一致）、§3 依賴方向（補上範例資料，分層以 §1 為準） | [11](domains/11-semantic-spec.md)、[20](cross-cutting/20-storage-identity.md)、[27](cross-cutting/27-review.md)、[10](domains/10-ideas.md)、[02](02-domain-map.md) |
| D154 | Asset 不另外設權限分類，有任何一個內容分類撰寫權限就能上傳和替換；沿用 uiux，同一個 ID 可以替換內容；替換後引用它的資源算受影響（D147），照影響確認串處理，Asset 本身不另外套用核准規則 | [20](cross-cutting/20-storage-identity.md)、[22](cross-cutting/22-access-approval.md) |
| D155 | Review 錨點新增 `{apiId, operationId}`（寫法和 D80 的 operation 引用相同）和 `{dictionaryId, key}` | [27](cross-cutting/27-review.md) |
| D156 | 交接的展開：Feature 另外用 `motivates` 反查，加上動機 Story 的摘要；範圍可以是 View、Flow、Partition、API operation，這時先反查一步找到連到的 Rule、Clause、Feature，再照既有規則展開；UI 只展開範圍內的 View 和 Flow，範圍外、也實現同一條 Rule 的 View 只列出參照 | [18](domains/18-handoff.md)、[20](cross-cutting/20-storage-identity.md) |
| D157 | 第 2 階段相關的草案轉成共識：13 §4 export interface 的限制（manifest schema 照 D116 在第 2 階段開工前決定）；15 §2 第一版不存 key 層級的說明和字數上限（已在 backlog）；15 §3 責任分工；14 §4 第 2 點和 15 §6 證據的 i18n（截圖就是翻譯後的畫面，不另外存翻譯內容）；14 §3 和 13 §6 的生命週期圖和 02 對齊：「審查」不是狀態，核准和 merge 分開寫（D124） | [13](domains/13-design-system.md)、[14](domains/14-ui-spec.md)、[15](domains/15-i18n.md) |
| D158 | View 的 `feature` 標籤移除：對應 Feature 改用 `realizes`，分組改用 Partition，要依 Feature 分組顯示時從 `realizes` 反查；14 §2 其餘各點確認，View 的結構修改改用 SourcePatch，和草圖的 `update_sketch` 一致 | [14](domains/14-ui-spec.md) |
| D159 | 證據記錄擷取時所有渲染輸入的摘要，任何一項改變就算過期：View 和 Variant 的 revision、引用到的範例資料和 Asset、交給 renderer 的字典內容、Design System 版本 hash、渲染情境（viewport、主題、Locale）、specdesk 渲染外殼的版本；顯示過期時列出是哪一項改變（細化 D30 只比對 Design System 版本的做法） | [14](domains/14-ui-spec.md)、[01](01-lifecycle.md) |
| D160 | 翻譯缺漏的處理：「key 在字典裡」指字典的預設 Locale 有這個 key，缺少時擋 G2；其他 Locale 缺少翻譯預設只提示，Workspace 設定可以改成擋 G2；沒有任何 View 用到的 key 只提示 | [15](domains/15-i18n.md)、[01](01-lifecycle.md) |
| D161 | 切換 Design System 版本時，指定它的 Partition 底下所有正式 View 都算受影響（套件是整包程式碼，從 manifest 看不出哪個 widget 的實作改了），開一串 `ui` 分類的影響確認串，一位有定案權限的成員確認一次即可；manifest 差異列出的 widget 變動作為檢查重點的提示；違反 G1 的 View 照 D81 在同一個變更集修好（Partition 本身另外開 `config` 確認串，見 D172） | [13](domains/13-design-system.md)、[21](cross-cutting/21-relations.md) |
| D162 | uiux dogfood 的 `.uiux/` 和從 uiux 複製來的 `.spec/` 只當參考資料，不轉換：範圍和格式差異大，轉換後大部分仍要重寫。specdesk 自己的規格在第 1、2 階段完成後重新撰寫，依 D70 放在專用的規格 repo，照既有專案導入的流程（D137）分批寫入；不做轉換腳本和匯入指令，archive uiux 和 spec-tool 時寫明沒有自動轉換；發佈前格式改變時，由 Agent 或一次性的腳本調整 specdesk 自己的規格（修訂 D112） | [26](cross-cutting/26-packaging-migration.md)、[28](cross-cutting/28-release-snapshot.md)、[14](domains/14-ui-spec.md) |
| D163 | 剩下的草案轉成共識：12 §2 草圖的細節（約 1 秒的速度目標是效能目標，不是 G 檢查或驗收門檻）；23 §8 GitHub／GitLab 的其他用途（`prepare_work_items` 只產生 Issue 草稿，建立 Issue 由人的 Agent 用官方 MCP 執行）。第一版範圍內的〔草案〕段落全部確認，只剩 15 §7 第一版不做的未來議題 | [12](domains/12-wireframes.md)、[23](cross-cutting/23-git-team-server.md) |
| D164 | 程式碼 repo 裡從 uiux 複製來的 `.spec/` 和 `.uiux/` 先保留，目前的開發流程仍然依賴它們；開始在 specdesk 撰寫自己的規格時，再另外處理移除（需要另外授權）；參考來源是 uiux repo 和 Git 歷史（第 0 階段一開始就移出版控，改放在 gitignored 的 `.reference/`，見 D188） | [26](cross-cutting/26-packaging-migration.md) |
| D165 | 全文審查後的修正：16 §2.1（API 的 diff、Impact 和關聯）、21 §4 驗證和 §5 Impact、11 §2 重用的語意模型、27 §2 Review 的四種狀態轉成共識；24 §1 的工具分組是共識，名稱在實作時決定，補上主題、字典、Workspace 配置、Asset、通用原子改名、變更集生命週期、影響確認和通知、證據擷取的工具；SEP-2640 在 Agent 端的支援第 6 階段發佈前再查證；26 §2 階段表補上漏排的決定；backlog 補上 OIDC、LDAP；「核准並 merge」改成兩個動作的寫法；因為 D162 不轉換資料，拿掉「v4 ID 仍然有效」（修訂 D134 的這一點） | [16](domains/16-api-contract.md)、[21](cross-cutting/21-relations.md)、[24](cross-cutting/24-mcp-skills.md)、[26](cross-cutting/26-packaging-migration.md)、[20](cross-cutting/20-storage-identity.md) |
| D166 | Workspace 設定以哪個分支的版本為準：跟著變更集判斷的（核准規則、能否核准自己的變更、merge 方向）以目標分支為準；整個專案共用的（長期分支清單、預設目標分支、歸檔分支、歸檔設定、個人 token 政策）以專案預設分支為準，也就是遠端 HEAD，資料庫有覆寫時以覆寫為準；修改都走變更集 | [23](cross-cutting/23-git-team-server.md)、[22](cross-cutting/22-access-approval.md) |
| D167 | 沒有內容分類的錨點由誰定案：`{changeSetId}` 看變更集改到的任一分類的定案權限，還沒改到任何資源時看「merge 變更集」權限；`{scope:"workspace"}` 看 `config.finalize`；錨定在 Asset 上的看任一內容分類的定案權限 | [27](cross-cutting/27-review.md) |
| D168 | 職責範本補上：正式交付給 PM 和 Release 負責人；`config.finalize` 給專案設定；`design-system.finalize` 給 UX | [22](cross-cutting/22-access-approval.md) |
| D169 | 流程類和專案管理的權限 key：`changeset.merge`、`branch.merge`、`release.tag`、`handoff.deliver`、`project.admin` | [22](cross-cutting/22-access-approval.md) |
| D170 | 必須擷取的正式證據：每個正式 View 的 `capture` 沒有關掉的 Variant × Partition 選用的 viewport、主題、Locale 集合；Locale 預設只有字典的預設 Locale，沒有字典時只用一個不帶 Locale 的情境。有 `ui.write` 的人或 Agent token 可以對變更集、長期分支或 tag 觸發擷取，擷取不算內容寫入；證據以渲染輸入的摘要為鍵，輸入沒變就沿用；自動擷取列入 backlog（修訂 #491 的「每個 View 只要求一組」） | [14](domains/14-ui-spec.md)、[13](domains/13-design-system.md) |
| D171 | 不使用主機的 Git 憑證，本機部署也用服務產生的 SSH 金鑰或 HTTPS token，認證每個專案一份、加密存在資料庫；23 §7 的其餘細節轉成共識（修訂 D27 的這一點） | [23](cross-cutting/23-git-team-server.md) |
| D172 | Partition 指定 Design System 和字典是結構性引用，照 D147 算受影響：切換 Design System 版本或修改字典時，指定它的 Partition 算受影響，開 `config` 分類的影響確認串；切換 Design System 版本時另外照 D161 開 `ui` 分類的影響確認串 | [21](cross-cutting/21-relations.md)、[13](domains/13-design-system.md) |
| D173 | 核准規則裡解析不到的職責條件（職責被刪除，或資料庫遺失、在同一個 repo 重建專案）自動改成「N 位有這個分類核准權限的人」，Workbench 提示規則需要修改（修訂 D124 的這一點） | [22](cross-cutting/22-access-approval.md) |
| D174 | 不沿用 uiux 儲存引擎的 impact acknowledgement（刪除或改名時呼叫端要帶確認旗標），改用事先查詢 Impact 和影響確認串 | [20](cross-cutting/20-storage-identity.md) |
| D175 | G0 偵測到空的 repo（沒有任何 commit）就拒絕，提示先在平台上建立第一個 commit | [23](cross-cutting/23-git-team-server.md) |
| D176 | 同步以資源為單位判斷衝突：雙方改到同一個資源就是衝突，不使用行層級合併；同步把變更集相對原本 base 的差異 replay 到新 base，改目標也一樣；衝突時同步前的 head 保留成 Git ref。D59 的 JSON 格式不變，理由改成 diff 好讀、外部工具好處理（修訂 D59 的理由） | [23](cross-cutting/23-git-team-server.md)、[20](cross-cutting/20-storage-identity.md) |
| D177 | 以職責身分核准：核准時勾選代表哪些職責，一次可以勾多個；核准算進這些職責涵蓋、變更集有改到的分類；一個人可以用不同職責滿足同一分類的不同條件，「N 位有核准權限的人」同一人只算一次；Workspace 設定可以要求同一分類的多個條件由不同的人滿足，預設關閉；merge 時用當下的權限重新計算；trailer 的 `Approved-By` 加上 `as <職責>`（修訂 D124、D128） | [22](cross-cutting/22-access-approval.md) |
| D178 | D23 依分類判斷作者：在某個分類寫過資源的人，才算那個分類的作者（修訂 D23） | [22](cross-cutting/22-access-approval.md) |
| D179 | Agent token 可以限定代表哪些職責：權限上限是這些職責的聯集扣掉不能授予 Agent token 的權限，MCP 只回傳這些職責的撰寫指引（修訂 D85） | [22](cross-cutting/22-access-approval.md)、[24](cross-cutting/24-mcp-skills.md) |
| D180 | 分支合併時，來源分支上不是 specdesk 產生、改到 Workspace 的 commit，改成開合併變更集照核准規則核准；部署文件建議長期分支只開放 bot push；新增權限 key `branch.create`（建立長期分支），放進 Release 負責人範本（修訂 D83 的分支合併不套用核准規則） | [23](cross-cutting/23-git-team-server.md)、[22](cross-cutting/22-access-approval.md) |
| D181 | 專案狀態：設定中、未初始化、正常、認證失效、封存、已刪除，各自開放的介面寫在 29 §8；G0 在 clone 成功時就算完成；目標分支上還沒有 Workspace 時，merge 的 schema 檢查視為通過 | [29](cross-cutting/29-platform-accounts.md)、[23](cross-cutting/23-git-team-server.md)、[22](cross-cutting/22-access-approval.md) |
| D182 | 變更集有寫入序號（內容寫入和解衝突加一，沒有衝突的同步不加），核准要帶審查人看到的序號；merge 期間持有變更集的寫入鎖；改目標讓核准全部作廢，權限和開變更集相同 | [23](cross-cutting/23-git-team-server.md) |
| D183 | merge 的失敗路徑：push 被拒分成 non-fast-forward（重試，有上限）和權限或保護造成的拒絕（停止並回傳診斷）；資料庫和 Git 不一致時以遠端 Git 為準，依 trailer 自動把已 merge 的變更集標好，本機目標分支 ref 重設成遠端，交易日誌復原後補 commit | [23](cross-cutting/23-git-team-server.md) |
| D184 | 變更集備份的 trailer 補上 `Title`、`Author`、`Base`；還原後一律是草稿、沒有核准，對應不到帳號的寫入者用顯示名稱顯示 | [22](cross-cutting/22-access-approval.md)、[23](cross-cutting/23-git-team-server.md) |
| D185 | 封存的順序：停止接受新 merge → 等佇列清空 → 歸檔 merge（失敗時留言串留在資料庫並告知）→ 設成唯讀；封存中的專案不能 merge | [29](cross-cutting/29-platform-accounts.md)、[22](cross-cutting/22-access-approval.md) |
| D186 | 各介面接受的憑證：Workbench 用 session cookie；API 接受 Bearer token，或 cookie 加上 Origin 檢查；MCP 只接受 Bearer token；預覽用專用憑證。token 建立時帶到期日，平台的最長效期在每次請求時檢查 | [29](cross-cutting/29-platform-accounts.md)、[22](cross-cutting/22-access-approval.md) |
| D187 | 其他第 0 階段的補充：停用帳號只是旗標、可以恢復，造成專案沒有管理者時標成「沒有人管理」；重新產生密碼設定連結記進平台 audit log 並讓既有 session 失效；`SPECDESK_SECRET_KEY` 用 HKDF 導出兩把子金鑰並支援輪替；分支樣式的語法在第 0 階段開工前決定；第 0 階段的驗收情境擴充，並寫明合併前限制在各階段生效的範圍（分支樣式的語法見 D189） | [29](cross-cutting/29-platform-accounts.md)、[23](cross-cutting/23-git-team-server.md)、[26](cross-cutting/26-packaging-migration.md)、[22](cross-cutting/22-access-approval.md) |
| D188 | 後續階段才需要的 uiux 程式碼，以及 `.spec/`、`.uiux/`，在第 0 階段一開始移出版控；本機放在 gitignored 的 `.reference/`，內容是 uiux `1e82b6db` 的完整快照，可以用 `git archive 1e82b6db` 隨時重建，供 Agent 參考（修訂 D164） | [26](cross-cutting/26-packaging-migration.md) |
| D189 | 分支樣式的語法比照 GitHub ruleset 的 fnmatch：`*` 不跨 `/`，`**` 可以跨 `/`，`?` 是單一字元，`[...]` 是字元類別，其餘照字面比對；大小寫有別；比對分支的短名稱 | [23](cross-cutting/23-git-team-server.md) |
| D190 | `SPECDESK_SECRET_KEY` 在所有模式都必填，包括本機開發和測試；沒有設定時啟動失敗，錯誤訊息附上產生金鑰的方法；不自動產生，金鑰不和 SQLite 資料庫一起放在資料目錄 | [29](cross-cutting/29-platform-accounts.md) |
| D191 | 同一個資料目錄同時只能有一個 specdesk 實例：服務啟動時獨占資料目錄，已經有實例在執行就拒絕啟動，程序結束時釋放；這個實例守衛和並行控制用的應用層鎖分開，不改變 D134；部署文件要求更新時先停掉舊的實例，不使用新舊重疊的 rolling update | [20](cross-cutting/20-storage-identity.md)、[25](cross-cutting/25-deployment.md) |
| D192 | 平台政策的預設值：只有平台管理員能建立專案、token 最長效期 365 天、密碼最短 12 個字元、登入頻率限制每 60 秒 10 次；都可以用環境變數調整 | [29](cross-cutting/29-platform-accounts.md) |
| D193 | 平台管理的 CLI 指令（例如建立第一位平台管理員）可以在伺服器執行時使用；它們只寫平台資料庫，不碰 clone、worktree 和交易日誌，也不取得實例守衛 | [29](cross-cutting/29-platform-accounts.md) |
| D194 | 實例守衛也記在資料庫：資料庫裡放一筆實例租約（實例 ID 加心跳時間），另一個實例的租約還有效就拒絕啟動，過期後才能接手；防止不同資料目錄的實例共用同一個 PostgreSQL（補充 D191） | [20](cross-cutting/20-storage-identity.md)、[25](cross-cutting/25-deployment.md)、[29](cross-cutting/29-platform-accounts.md) |
| D195 | 本機帳號的細節：重新產生設定連結就是重設密碼，同時清掉目前的密碼；設定連結預設 24 小時有效；session 閒置 14 天或登入滿 30 天失效；停用或拿掉最後一位平台管理員不擋，由 CLI 補救；平台 audit log 不記登入成功或失敗（失敗由頻率限制處理） | [29](cross-cutting/29-platform-accounts.md) |
| D196 | 專案 slug：1–40 個小寫英數字和 `-`，開頭和結尾是英數字；平台內不重複；建立後不能改；不能長得像專案 ID；專案刪除後可以重新使用 | [29](cross-cutting/29-platform-accounts.md) |
| D197 | 專案狀態表沒寫明的格子：認證失效時留言、核准、定案也暫停；封存時不能新增成員、加職責、發 token 或改 G0 設定，但可以縮減存取（移除成員、拿掉職責、撤銷 token，仍受最後一位專案管理的限制）；設定中的專案可以封存 | [29](cross-cutting/29-platform-accounts.md) |
| D198 | token 的權限在建立時明確選定，本人之後拿到新職責不會跟著變大；本人可以在 Workbench 調整自己 token 的權限、限定的職責和名稱，仍受上限限制、類型不能改；實際權限是選定權限和目前上限的交集，每次請求重新計算；token 名稱是它和擁有者一起顯示的身分 | [22](cross-cutting/22-access-approval.md) |
| D199 | 平台調低 token 最長效期時，超過的既有 token 撤銷並記進操作紀錄，調回來也不會恢復 | [22](cross-cutting/22-access-approval.md)、[29](cross-cutting/29-platform-accounts.md) |
| D200 | 專案管理者可以撤銷成員的 token（不能建立或調整），記進操作紀錄，封存中也可以 | [22](cross-cutting/22-access-approval.md) |
| D201 | SSH 主機金鑰：G0 精靈取得後顯示指紋，由專案管理者確認才儲存，也可以貼上 known_hosts；不自動信任第一次連線；之後改變時停止連線、要重新確認 | [23](cross-cutting/23-git-team-server.md) |
| D202 | 已經 clone 的專案，fetch 或 push 找不到 repo、主機金鑰改變，也算認證失效；暫時性錯誤只記錄並重試 | [23](cross-cutting/23-git-team-server.md)、[29](cross-cutting/29-platform-accounts.md) |
| D203 | 遠端 URL 在 clone 之後不能改，要換 repo 就建立新專案；更換遠端 URL 列入 backlog | [23](cross-cutting/23-git-team-server.md) |
| D204 | 定期 fetch 的間隔預設 5 分鐘，各專案可以調整 | [23](cross-cutting/23-git-team-server.md) |
| D205 | G0 和 fetch 可以連線的主機第一版不限制，列入 backlog；連線失敗的回應只帶分類，不帶 git 的原始輸出 | [23](cross-cutting/23-git-team-server.md) |
| D206 | 操作紀錄裡的「退回」指 merge 被擋下：push 被遠端拒絕，或合併前的限制擋下 | [22](cross-cutting/22-access-approval.md) |
| D207 | 操作紀錄和平台 audit log 第一版不清理，保存期限列入 backlog | [22](cross-cutting/22-access-approval.md) |
| D208 | 資料目錄遺失而開啟中的變更集沒有遠端備份時，變更集保持開啟、內容回到目標分支的版本、回到草稿、核准作廢，Workbench 和操作紀錄標明內容丟失，由人決定重寫或放棄 | [23](cross-cutting/23-git-team-server.md) |
| D209 | 不是服務自己推的（外來的）變更集備份，只能用本機的內容重新備份或放棄變更集，放棄時不刪外來的備份；「採用外來的備份」列入 backlog | [23](cross-cutting/23-git-team-server.md) |
| D210 | 變更集的遠端備份帶 HMAC 簽章（`SPECDESK_SECRET_KEY` 導出的子金鑰，目前和舊的金鑰都接受）；只有驗得過簽章的備份才自動採用為自己的，是自己備份鏈的後代不夠 | [23](cross-cutting/23-git-team-server.md)、[22](cross-cutting/22-access-approval.md)、[29](cross-cutting/29-platform-accounts.md) |
| D211 | 「不同的人」開關關閉時，一個職責在同一分類只填一個條件；同一個人要滿足兩個條件，要勾兩個職責 | [22](cross-cutting/22-access-approval.md) |
| D212 | merge 之前，核准人可以撤回自己的核准，記進操作紀錄；不能撤回別人的核准 | [22](cross-cutting/22-access-approval.md) |
| D213 | Workspace 至少要有一個 Partition，名稱在 Workspace 內不重複，沒有內容引用時可以刪除 | [20](cross-cutting/20-storage-identity.md) |
| D214 | 移除 `specdesk init`，Workspace 只透過初始化變更集建立 | [23](cross-cutting/23-git-team-server.md) |
| D215 | git 的擁有者檢查不放寬：啟動時資料目錄或 clone 的擁有者不是目前的使用者就拒絕啟動；執行中遇到 dubious ownership 當成本機設定錯誤，只記錄並標出，不重新 clone | [25](cross-cutting/25-deployment.md) |
| D216 | 服務的 merge commit 帶 HMAC 簽章 trailer（比照 D210）；只有簽章驗得過的 merge commit 才把變更集標成已 merge，驗不過的只是自稱已 merge：不關掉變更集、擋住它的 merge、標出來交給人處理 | [23](cross-cutting/23-git-team-server.md)、[22](cross-cutting/22-access-approval.md) |
| D217 | merge commit 的 Git author（bot 身分）是選填的專案設定，預設 `specdesk <specdesk@specdesk.invalid>` | [23](cross-cutting/23-git-team-server.md) |
| D218 | 「自稱已 merge」的標記由建立者或有「merge 變更集」權限的人確認不是這個變更集的 merge 之後解除，記進操作紀錄 | [23](cross-cutting/23-git-team-server.md) |
| D219 | merge 結果不明的期間可以放棄變更集（寫入照樣擋住）；放棄之後發現那次 merge 其實落地了，改標成已 merge，記進操作紀錄 | [23](cross-cutting/23-git-team-server.md) |
| D220 | 分支合併時，來源分支上 Workspace 以外的變更照 Git 的 merge 帶過去，不驗證、不需要核准；這些檔案有衝突時拒絕分支合併並附上診斷，由人用一般的 Git 流程解決。「只改到 Workspace 資料夾」只限 specdesk 自己寫入的內容（修訂 22 §3 的分支合併和合併變更集兩欄） | [23](cross-cutting/23-git-team-server.md)、[22](cross-cutting/22-access-approval.md) |
| D221 | 雙方把同一個資源改成相同的內容時不算衝突，同步和分支合併都適用（補充 D176） | [23](cross-cutting/23-git-team-server.md) |
| D222 | 沒有衝突、只因為外部 commit 而開的合併變更集，一開始就是「可以審查」；有衝突時是草稿 | [23](cross-cutting/23-git-team-server.md) |
| D223 | MCP 沒有 session（2026-07-28 版的協定每次呼叫是獨立的請求），拿掉「session 的預設變更集」：寫入和變更集操作的工具一律帶變更集 ID（修訂 23 §3 第 3 點、24 §1） | [23](cross-cutting/23-git-team-server.md)、[24](cross-cutting/24-mcp-skills.md) |
| D224 | 服務的簽章（變更集備份、merge commit、歸檔 commit）綁定專案 slug：別的專案簽的 commit 和備份在這個專案驗不過；資料庫遺失後用同一個 slug 重建專案，舊的簽章仍然有效。殘留風險：專案刪除後另一個專案用同一個 slug 建立，舊簽章對它有效 | [23](cross-cutting/23-git-team-server.md)、[29](cross-cutting/29-platform-accounts.md) |
| D225 | 分支上的 Workspace 設定讀不到或不合法時，核准規則、合併前的限制、長期分支和 merge 方向，改用服務記下的這個分支最後一份有效設定判斷，所以修正設定的變更集照常核准後可以 merge；直接 push 壞掉的設定不能拿來放寬規則。從來沒有讀到有效設定的分支維持擋下；個人 token 政策仍照禁止處理 | [23](cross-cutting/23-git-team-server.md) |
| D226 | HTTPS token 在到期前 14 天開始提醒專案管理者 | [23](cross-cutting/23-git-team-server.md) |
| D227 | push 時認證通過、但沒有寫入權限（例如 HTTPS 的 403 "Permission denied"、唯讀的 deploy key），算 D183 的「權限造成的拒絕」：停止這次 merge、回傳診斷碼和設定指引、不重試；專案不進入認證失效 | [23](cross-cutting/23-git-team-server.md)、[29](cross-cutting/29-platform-accounts.md) |
| D228 | P0-20 的驗收：CI 為了 Actions 額度停用期間，開發中以本機的 `pnpm check` 和 `pnpm test:postgres` 全綠為準；最後一個 PR 臨時啟用 workflow、手動跑一次完整 CI，通過才算驗收，跑完再停用 | [docs/plan/phase-0.md](../plan/phase-0.md) |
| D229 | P0-20 的崩潰復原：merge 的三個時間點（push 前、push 後、遠端稍後才套用）用真的伺服器程序加 git hook 停住後 SIGKILL；寫入中途、同步中途沿用既有的程序內模擬測試 | [docs/plan/phase-0.md](../plan/phase-0.md) |
| D230 | 寫入衝突中的資源一律要帶目標分支版本的 `expectedRevision`；沒帶或帶我方的舊 revision 都拒絕並回傳衝突的診斷，HTTP 和 MCP 相同 | [23](cross-cutting/23-git-team-server.md) |
| D231 | 有生命週期的主體（例如變更集、專案、Review 留言串）可以建一個選用的一等資源 Lifecycle：用 merifold 的有限狀態行為模型描述主體的狀態和事件；它不是整個語意模型必經的骨幹，沒有生命週期的內容維持 Rule、Clause 和 Contract；Rule 和 Clause 可以錨定到 Lifecycle 的狀態或轉換；從模型的路徑衍生 Gherkin 和測試路徑（2026-12-02 試作的結論） | [11](domains/11-semantic-spec.md)、[26](cross-cutting/26-packaging-migration.md) |
| D232 | 有 Lifecycle 的範圍裡，權威分工是「模型管順序，Rule 管條件」：哪些事件在哪個狀態能發生、會到哪裡，以 Lifecycle 為準；條件和資料以錨定在那個轉換上的 Rule 為準；模型用具名的條件事件代表條件的結果，每個條件事件都要連到一條 condition Rule | [11](domains/11-semantic-spec.md) |
| D233 | Lifecycle 放進第 1 階段，和語意規格一起做，specdesk 重寫自己的規格時就能用 | [26](cross-cutting/26-packaging-migration.md) |
| D234 | specdesk 以 merifold 為相依套件。分析能力只有在需要 merifold 內部（共用的 budget、factorization、計畫的來源）、依賴 merifold 的 Config 語法，或修正它既有契約的缺陷時才加進 merifold：原子改名（`renameConfig`）、新增 member 時比較和影響分析仍能對齊（`alignment: 'project'`）、依事件效果選的測試覆蓋（`{ kind: 'effects' }`），預定在 0.2.0。折疊和細化檢查、比較時隱藏事件、事件發動者和「只用使用者事件走得出去」的檢查、錨點格式、guard 寫法、數量不固定的主體，由 specdesk 的整合層用 merifold 的公開 API 做；有第二個使用者或規模上的證據時再搬進 merifold（2026-12-02 修訂；deviltea-labs#112、#99） | [26](cross-cutting/26-packaging-migration.md) |
| D235 | Rule 和 Clause 可以選擇用決策表當內文：條件有有限的 domain，可以引用 Lifecycle 的成員狀態；輸出有 domain；hit policy 只有 unique、first、deny-overrides；檢查完整性（可以宣告不可能的組合）、矛盾和重疊、到不了的規則，引用的 Lifecycle 狀態不存在時報錯。D232 的 condition Rule 也接受決策表，用指定的輸出值當條件事件的 guard，並檢查「發生」和「不發生」都有規則產生。「狀態 × 操作」這類表屬於 Lifecycle 的權威範圍，只當 Lifecycle 的呈現或撰寫方式（2026-12-03 依 D262 修訂：權限類的「狀態 × 操作」表可以寫成決策表，這時決策表是權威，順序仍然以 Lifecycle 為準）。第 1 階段做 | [11](domains/11-semantic-spec.md)、[26](cross-cutting/26-packaging-migration.md) |
| D236 | 專案狀態的合併規則照實作：各狀態沒有列出的介面一律關閉；認證失效和封存只收緊，不打開狀態本身沒開放的介面；拒絕的原因依「已刪除 → 封存 → 設定中或未初始化 → 認證失效」的順序回報。追認實作替表格空白格做的決定：未初始化時不開放讀取、留言、定案、建立長期分支和 release tag，可以調整成員和職責、改 G0 設定；設定中可以調整成員和職責；認證失效時不能建立長期分支和 release tag（都要 push） | [29](cross-cutting/29-platform-accounts.md) |
| D237 | push 被拒時，租約過時（stale info）和 ref 被鎖住（cannot lock ref 這類）都算暫時性的拒絕，和 non-fast-forward 一樣重新 fetch、同步後重試，共用次數上限；第一次 push 被明確拒絕仍算確定沒有落地（23 §5 第 5 點） | [23](cross-cutting/23-git-team-server.md) |
| D238 | slug「不能長得像專案 ID」指任何 UUID 樣式，比對前先去掉前後空白（D196）；Partition 名稱不重複的比較先做 NFKC 正規化、不分大小寫（D213） | [29](cross-cutting/29-platform-accounts.md)、[20](cross-cutting/20-storage-identity.md) |
| D239 | 個人 token 政策是每次請求時的限制，不改動 token 選定的權限：政策改成禁止時那些權限立即失效，改回允許後原本選定的權限照常生效（和 D199 調低最長效期時撤銷不同） | [22](cross-cutting/22-access-approval.md) |
| D240 | 第 1 階段的結束條件等 merifold 0.2.0 發布；0.2.0 晚到時，先完成其他工作項目，並開始重寫 specdesk 自己不用 Lifecycle 的規格（2026-12-03） | [26](cross-cutting/26-packaging-migration.md)、[plan/phase-1](../plan/phase-1.md) |
| D241 | Lifecycle 和決策表的檢查結果（assertion FAIL、`define()` 的 warning、整合層 lint、決策表的缺口和矛盾、「狀態 × 操作」表沒有答案的格子）在寫入和 merge 時都只是診斷，在交接範圍內列進 `readiness.advisory`；`define()` 的 error（模型無效）擋寫入；引用的目標不存在照 D110（2026-12-03；同日依 D265 修訂：診斷分成四種，其中已知矛盾擋 G2、不擋 merge，可以由人豁免） | [11](domains/11-semantic-spec.md)、[18](domains/18-handoff.md) |
| D242 | G2 的測試依據覆蓋承認模型衍生的路徑：錨定在轉換上的 permission、invariant Rule 可以由衍生路徑示範（錨定在狀態上的 invariant Rule，在那個狀態出現在衍生路徑上時也算，2026-12-03 依 D248 修訂），顯示成「衍生」，和手寫 Scenario 分開；condition、data Rule 仍然要有 Scenario 或測試案例；測試依據覆蓋預設仍然不阻擋。這是 D95「結構性引用不參與覆蓋率計算」在這個情況的例外（2026-12-03；同日依 D264 修訂：覆蓋改成「至少有一個被接受的驗證依據」，permission Rule 不再算「衍生」，invariant Rule 描述成衍生路徑的證據） | [11](domains/11-semantic-spec.md)、[21](cross-cutting/21-relations.md)、[18](domains/18-handoff.md)、[19](domains/19-test-cases.md) |
| D243 | 第 1 階段計畫的其他問題照建議：(1) 第 1 階段的 Lifecycle 直接寫 merifold 的合成加外殼，有 guard 寫法的撰寫格式等重寫完 specdesk 自己的規格再考慮（2026-12-03 依 D262 改列 backlog，當長期研究）；(2) Rule、Clause 之間的文字引用用 `{{ref:<內部 ID>}}` 標記，Impact 暫時照 D147；(3) Lifecycle 的 Impact 不縮小範圍，行為差異只是附加資訊；(4) 次數、重試和時間一律用具名事件代表，寫進 skill；(5) Lifecycle 屬於 `semantic` 分類，不新增分類 ID；(6) 試作找到的第 0 階段候選缺口（merge 第 1 步的 fetch 因為非認證的原因失敗、D219 和 D132 的寫法、專案狀態表還沒有答案的 6 格；原本寫 18 格是 D236 之前的數字，2026-12-03 更正）在重寫 specdesk 自己的規格之前處理；(7) 11 §2 排除的「生命週期」指節點本身的狀態（2026-12-03） | [11](domains/11-semantic-spec.md)、[21](cross-cutting/21-relations.md)、[20](cross-cutting/20-storage-identity.md)、[plan/phase-1](../plan/phase-1.md) |
| D244 | merge 第 1 步的 fetch 因為認證以外的原因失敗（例如網路中斷）時，這次 merge 停止：沒有 push，變更集不變（維持開啟、核准保留，不算 D206 的「退回」），回應只帶失敗的分類（D205），由人重試；已經有一筆結果不明的紀錄時保留紀錄，回應「結果不明」，不說「沒有 merge」（2026-12-03） | [23](cross-cutting/23-git-team-server.md) |
| D245 | Workbench 在變更集清單的標記和詳細頁的橫幅標出「已放棄，merge 結果不明（之後可能變成已 merge）」（2026-12-03） | [23](cross-cutting/23-git-team-server.md) |
| D246 | 認證失效時，增加和縮減存取（成員、職責、token）照常開放，因為只動資料庫；縮減照 D197。追認 `src/platform/projects/state.ts` 的實作（2026-12-03） | [29](cross-cutting/29-platform-accounts.md) |
| D247 | Impact、D149 的「這個變更集也改到它」、D152 的「上游又被修改」、Review 的錨點和交接的 pin 都以節點（Rule、Clause）為單位，不以內嵌它的 Feature、Contract 資源為單位；`pinned.resources` 另外記每個節點的 digest（2026-12-03） | [21](cross-cutting/21-relations.md)、[27](cross-cutting/27-review.md)、[18](domains/18-handoff.md) |
| D248 | 錨定在狀態上的 invariant Rule，在那個狀態出現在衍生路徑上時，算由衍生路徑示範（修訂 D242）（2026-12-03；同日依 D264 修訂：改成 invariant 錨點這種驗證依據，在 D261 的時機之前描述成衍生路徑的證據） | [11](domains/11-semantic-spec.md)、[21](cross-cutting/21-relations.md) |
| D249 | Asset 的檔案需要 0 位核准（N = 0）；只改 Asset 的變更集仍然要「merge 變更集」權限；引用 Asset 的節點照常需要核准；單一檔案的大小上限是平台設定；第一版不用 Git LFS（2026-12-03） | [20](cross-cutting/20-storage-identity.md)、[22](cross-cutting/22-access-approval.md) |
| D250 | 第 1 階段計畫和 PR #66 裡其餘的草案照建議確認：11 §2、§6、§7、§8，18 §2.1，20 §2、§3，21 §2、§5，24 §1。包括：關係的目標種類不對和重複的關係在寫入時拒絕（D110 的「不擋寫入」只適用目標不存在和已軟刪除）；刪掉還被引用的 Lifecycle 名稱照 D110（寫入成功、merge 被擋）；批次寫入用 `tmp:` 暫時代號；Gherkin 的 tag 是 `@spec:id:`，衍生的 Scenario 用 `@spec:lifecycle:`、`@spec:path:`。數量不固定的主體在重寫 specdesk 自己的規格時決定；認證失效和封存時的正式交付在第 6 階段決定（2026-12-03） | [11](domains/11-semantic-spec.md)、[18](domains/18-handoff.md)、[20](cross-cutting/20-storage-identity.md)、[21](cross-cutting/21-relations.md)、[24](cross-cutting/24-mcp-skills.md)、[29](cross-cutting/29-platform-accounts.md)、[plan/phase-1](../plan/phase-1.md) |
| D251 | 人也可以在 Workbench 上傳、替換、軟刪除 Asset（2026-12-03）：比照 Design System 套件，是「規格內容只由 Agent 透過 MCP 撰寫」（D9）的例外；HTTP 寫入的權限和 MCP 相同（D154），大小上限和類型檢查也相同（D249） | [20](cross-cutting/20-storage-identity.md)、[22](cross-cutting/22-access-approval.md)、[24](cross-cutting/24-mcp-skills.md) |
| D252 | 內嵌的 Rule 和 Clause 也軟刪除（2026-12-03）：從 Feature 或 Contract 刪掉時帶刪除標記留在檔案裡，可以用同一個 ID 復原；指向它的關係照 D110 的「已軟刪除」只產生警告，錨定在它上面的 Review 留言仍然看得到（D58、D247）；讀取、匯出和交接預設排除已刪除的節點 | [11](domains/11-semantic-spec.md)、[20](cross-cutting/20-storage-identity.md) |
| D253 | Feature 和 Contract 的 title 也只能一行，寫入時拒絕多行（2026-12-03）；較長的說明放 summary。Gherkin 匯出的 `Feature:` 標頭因此一定是一行 | [11](domains/11-semantic-spec.md) |
| D254 | 只調整 Rule 或 Clause 的順序，和只改 `notes` 一樣不讓引用方受影響（2026-12-03）；檔案改了，所以變更集照分類需要核准 | [21](cross-cutting/21-relations.md) |
| D255 | 兩個檔案出現同一個內嵌節點 ID（例如兩個變更集各自把同一條 Rule 搬到不同的 Feature，先後 merge 和同步）時（2026-12-03）：寫入時只拒絕這次新加進來的重複 ID；既有的重複照 20 §7 由 validate 產生診斷、擋 merge。修復方式：同一個 ID 在另一個檔案還沒刪除時，可以從其中一個檔案直接拿掉那一份，不留刪除標記（ID 沒有消失，不違反 D252） | [11](domains/11-semantic-spec.md)、[20](cross-cutting/20-storage-identity.md) |
| D256 | Lifecycle 的模型可以巢狀合成（2026-12-03）：外殼的狀態 key、錨點的 `state`、決策表條件的 `member`、`fold` 的 member 都用 member 路徑，以 `.` 連接各層 member 名稱，例如 `outer.inner=state`；一層的寫法 `<member>=<state>` 不變 | [11](domains/11-semantic-spec.md) |
| D257 | 已軟刪除的來源節點持有的引用指向不存在的目標時，merge 只警告，不擋（2026-12-03）；來源復原之後照一般規則（D110）檢查 | [21](cross-cutting/21-relations.md) |
| D258 | `{{ref}}` 在讀取和 Workbench 顯示時，用目標 statement 的第一行（截短、裡面的引用不再展開）代替 title；Rule、Clause 不加 title 欄位（2026-12-03） | [21](cross-cutting/21-relations.md) |
| D259 | statement 裡用 `\{{ref:` 表示字面文字，不當引用標記；其他以 `{{ref:` 開頭但格式不對的標記在寫入時拒絕，避免打錯的引用默默失去追蹤（2026-12-03） | [21](cross-cutting/21-relations.md)、[11](domains/11-semantic-spec.md) |
| D260 | Contract 的使用時機統一，解決三處互相衝突的說法（11 §2 的「跨 Feature、又需要獨立治理」、D141 的「只用在 OpenAPI 表達不了的外部契約」、11 §7.4 lint 的「空的狀態機改寫成 Contract、Clause」）（2026-12-03）：Contract 只用在 (a) OpenAPI 表達不了的外部契約（D141），或 (b) 同時適用於多個 Feature 的義務，用 `constrains` 表達；其他一律寫成所屬 Feature 的 Rule。拿掉「獨立治理」的說法，因為沒有機制支撐。11 §7.4 的 lint 改成「空的狀態機不需要 Lifecycle，改寫成 Rule（或決策表）」。Rule 和 Clause 要不要合併成一種節點，在 dogfood 之後、第 6 階段發佈之前，依 dogfood 的資料（互轉次數、分類爭議）決定 | [11](domains/11-semantic-spec.md) |
| D261 | Rule、Clause 有結構化內容（決策表）或受 Lifecycle 約束時，結構化內容是權威，statement 是摘要；兩者不一致是 review finding，交接寫明這條規則。錨點的種類（condition、data、permission、invariant）只描述用途，不再決定覆蓋。invariant 錨點要不要連到 merifold 的 assertion，在 dogfood 之後決定（2026-12-03） | [11](domains/11-semantic-spec.md)、[18](domains/18-handoff.md) |
| D262 | 修訂 D235（2026-12-03）：權限類的「狀態 × 操作」表可以寫成決策表，這時決策表是權威，不用 Lifecycle 的自我迴圈表達；順序仍然以 Lifecycle 為準。常見 Lifecycle 修改的 MCP 巨集操作在 dogfood 之後評估；編譯成 merifold Config 的專用撰寫格式列入 backlog，當長期研究。skill 列出不該用 Lifecycle 的反例（P1-29） | [11](domains/11-semantic-spec.md)、[24](cross-cutting/24-mcp-skills.md)、[backlog](backlog.md)、[plan/phase-1](../plan/phase-1.md) |
| D263 | 交接裡每一項 Lifecycle 分析結果都附上固定的假設說明：條件事件是環境的自由選擇；不含資料；不算次數，也沒有時間（2026-12-03）。整合層加上跨模型檢查：在可達、而且事件可以發生的快照上評估決策表的 guard，標出在那裡永遠成立或永遠不成立的 guard；決策表的缺口只回報可達的組合。用 merifold 的公開 API 做（D234），由 specdesk 負責。不做 data-aware 的 model checking | [11](domains/11-semantic-spec.md)、[18](domains/18-handoff.md)、[backlog](backlog.md)、[plan/phase-1](../plan/phase-1.md) |
| D264 | 修訂 D242、D248（2026-12-03）：測試依據覆蓋改成「每條 Rule、Clause 至少有一個被接受的驗證依據」，並回報依據的種類：Scenario（`demonstrates`）、測試案例（`verifies`）、通過檢查器的決策表、Lifecycle 檢查通過的 invariant 錨點（和 assertion 的精確連結照 D261 的時機決定；在那之前只對錨定在狀態或事件上的 invariant Rule，描述成衍生路徑的證據），或人在 review 接受的其他依據（例如指標和門檻、人工檢查）。permission Rule 不再算「衍生」覆蓋：事件可達顯示成「事件可達」，不算示範 | [11](domains/11-semantic-spec.md)、[01](01-lifecycle.md)、[18](domains/18-handoff.md)、[19](domains/19-test-cases.md)、[21](cross-cutting/21-relations.md)、[26](cross-cutting/26-packaging-migration.md)、[plan/phase-1](../plan/phase-1.md) |
| D265 | 修訂 D241（2026-12-03）：readiness 的診斷分成四種：未完成、檢查沒有完成（預算）、已知矛盾、覆蓋缺口。已知矛盾（例如 unique hit policy 下的矛盾、必要 assertion 被推翻）擋正式交付（G2），不擋 merge；assertion 標成必要或探索性，只有必要 assertion 的 FAIL 算矛盾；未完成和檢查沒有完成永遠不擋 merge（理由同 D81）。人可以 resolve 節點上的留言串並記錄 Decision（D76）來豁免已知矛盾，Decision 綁定節點的 digest（D247），內容改變時豁免失效。標示寫出實際檢查了什麼（例如「路徑在模型上重放成功」，不寫「經過檢查」）；交接的每一項證據都帶種類、主張和假設。G2 的閘門本身照計畫在第 6 階段實作 | [11](domains/11-semantic-spec.md)、[01](01-lifecycle.md)、[18](domains/18-handoff.md)、[27](cross-cutting/27-review.md)、[plan/phase-1](../plan/phase-1.md) |
| D266 | P1-29 擴充成兩份文件（2026-12-03）：撰寫方法（句型：把 EARS 的句型對應到錨點和 Rule，把 Design by Contract 的前置條件、後置條件、不變式對應到錨點的種類；粒度；每條需求都要回答的失敗和例外問題；表示法的選擇；定義放在哪裡），以及給 review Agent 和人用的審查準則（IEEE 29148 的品質特性）。dogfood 期間修訂 | [24](cross-cutting/24-mcp-skills.md)、[plan/phase-1](../plan/phase-1.md) |
| D267 | 領域定義和非功能需求（2026-12-03）：dogfood 期間，領域定義寫成定義類的 Rule，集中在一個 Feature，加上最小的標示讓覆蓋排除它們；非功能需求寫成 Rule，驗證依據是「其他、人接受」（D264）。要不要有專用的定義資源，在 dogfood 之後決定 | [11](domains/11-semantic-spec.md)、[plan/phase-1](../plan/phase-1.md) |
| D268 | dogfood 期間跑一次小規模的對照試驗（2026-12-03）：拿一章 RFC 做歷史重播，分兩組：結構化 Markdown 加上同一套撰寫方法（D266），對上 specdesk；同一個模型、預算和驗收標準。量測漏掉的下游修改、Impact 的準確度、實作違反隱藏測試的情況、撰寫的 token 和時間、人的審查時間。結果決定第 6 階段發佈前要不要做完整的三組對照研究（含 ablation） | [26](cross-cutting/26-packaging-migration.md) |
| D269 | 第一版維持 D9，但分開記錄兩件事（2026-12-03）：(1) 所有寫入都經過服務，這是產品的必要條件，ID 配發、交易、寫入時的檢查、暫時代號、衍生索引和變更集都依賴它；(2) 規格撰寫只用 MCP 是第一版的範圍選擇，不是必要條件；為了匯入和遷移，透過 HTTP（個人 token）開放批次寫入，在 dogfood 之後評估。降級路徑：平台停擺時，Workspace 的 JSON 仍然在 Git 裡讀得到；在服務以外做的修改由 merge 的驗證抓出來（21 §4） | [22](cross-cutting/22-access-approval.md)、[24](cross-cutting/24-mcp-skills.md) |
| D270 | 暫時維持資源模型（2026-12-03）；dogfood 期間收集統計（各種資源建立的數量、Rule 和 Clause 互轉的次數、review 時被改掉的錨點種類、寫入被拒絕的原因），dogfood 之後重新評估。第 1 階段計畫：進行中的 P1-05、P1-09、P1-18 照常完成；不受影響的 P1-10、P1-11、P1-12、P1-14、P1-22、P1-23 繼續；P1-15、P1-16、P1-19、P1-25、P1-26、P1-29 要把修訂後的規則（D261–D266）納入範圍才開始 | [26](cross-cutting/26-packaging-migration.md)、[11](domains/11-semantic-spec.md)、[plan/phase-1](../plan/phase-1.md) |
| D271 | 只改節點的 `derivedFrom`（來源主題），和只改 `notes`（D147）、只改順序（D254）一樣不讓引用方受影響（2026-12-03）；檔案改了，所以變更集照分類需要核准 | [21](cross-cutting/21-relations.md) |
| D272 | `{{ref}}` 標記只在讀取單一節點和 Workbench 換成顯示文字（D258）；大綱和搜尋回傳原始的 statement，因為它們是用來找節點的（2026-12-03） | [21](cross-cutting/21-relations.md) |
| D273 | `{{ref}}` 的跳脫和近似標記（2026-12-03）：(1) 只有緊接在 `{{ref:` 前面的反斜線有特殊意義：數量是奇數時，最後一個反斜線跳脫標記，是字面文字；數量是偶數 2n 時是真的引用，顯示成 n 個反斜線（`\\{{ref:<id>}}` 是字面的反斜線加上引用）；(2) 近似的標記在寫入時拒絕：大小寫不同（`{{REF:`）、裡面有空白（`{{ ref:`）、全形冒號或全形大括號、大括號和 `ref` 之間有零寬字元 | [21](cross-cutting/21-relations.md) |
| D274 | 一條 Rule 在兩份 Lifecycle 上有同名事件的 condition 錨點時，寫那個事件名稱的 `guards[].event` 在寫入時拒絕，作者要改名或拆開這條 Rule；guard 的格式維持 11 §8 的寫法（2026-12-03） | [11](domains/11-semantic-spec.md) |
| D275 | D152 的「上游又被修改」和 Impact 用同一個「修改」的判斷：只改順序（D254）、只改 `derivedFrom`（D271）都不會重開影響確認串（2026-12-03） | [27](cross-cutting/27-review.md) |

## 2026-12-04（owner 在決定頁面確認第二輪細節）

| # | 決定 | 章節 |
| --- | --- | --- |
| D276 | D265 四種診斷的歸屬：未完成＝作者還沒寫完的地方（決策表缺口、條件事件沒有 condition Rule、「狀態 × 操作」沒答案的格子、空的狀態機、dead end、過渡步驟只有一種結果、到不了的規則）；檢查沒有完成＝預算用完（Lifecycle 和決策表的 check_incomplete、`eventPath` 的 replay_incomplete）；已知矛盾＝規格自己打架（unique 下的決策表矛盾、必要 assertion FAIL、手寫 Scenario 的 `eventPath` 在模型上走不通（兩份權威不一致，D261）、可達快照上 guard 永遠成立或永遠不成立（D263））；覆蓋缺口＝D264 的驗證依據不足。輸出一致的重疊、first 下不會生效的規則（屬於未完成的「到不了的規則」）以外的提示、折疊的非決定性只列成資訊，不屬於四種 | [11](domains/11-semantic-spec.md)、[18](domains/18-handoff.md) |
| D277 | assertion 的必要標示放在 Lifecycle 外殼（和事件的發動者、狀態的過渡步驟同一層），作者明確標成必要（`necessary: true`）才算必要；沒標示算探索性，不擋交付（D265、D250） | [11](domains/11-semantic-spec.md)、[18](domains/18-handoff.md) |
| D278 | 豁免已知矛盾（D265）和「人在 review 接受的其他依據」（D264）用同一套機制：在節點上開留言串，resolve 時記錄 Decision（D76），Decision 帶種類「豁免」或「接受為驗證依據」，綁定節點當時的 digest（D247），內容改變就失效，需要定案權限（D125）。Lifecycle 的矛盾綁 `model` 的 digest（[18](domains/18-handoff.md) §2.1 交接用的那份），只改外殼的說明不會讓豁免失效 | [11](domains/11-semantic-spec.md)、[27](cross-cutting/27-review.md) |
| D279 | D264 的 invariant 錨點要同時滿足三個條件才算驗證依據：錨定的狀態或事件出現在衍生路徑上；那份 Lifecycle 的檢查有完成（不是檢查沒有完成）；沒有未豁免的必要 assertion FAIL。和 assertion 的直接連結仍照 D261 延到 dogfood 之後，現在不要求有對應的 assertion；顯示時照 D265 寫明檢查了什麼 | [11](domains/11-semantic-spec.md)、[18](domains/18-handoff.md) |
| D280 | D267 的定義類 Rule 用 Rule 上的選填欄位 `definition: true` 標示（Clause 沒有這個欄位）；測試依據覆蓋和 UI 需求覆蓋（D84）都排除它；照常可以被 `{{ref}}` 引用，也照常進 Impact | [11](domains/11-semantic-spec.md)、[01](01-lifecycle.md) |
| D281 | 交接的「過期」以 `pinned` 鎖定的 digest 判斷，不看檔案 revision；只改 `derivedFrom`、`notes` 或順序都不會讓交接過期（和 D254、D271、D275 一致）。revision 可以用來快速判斷「有沒有可能變了」，再用 digest 確認 | [18](domains/18-handoff.md) |
| D282 | 決策表的條件引用兩份不同的 Lifecycle 時，跨模型檢查（D263）的「可達組合」是各自可達狀態的直積，不推論兩者的關聯；交接的假設說明寫明這一點。這是保守的做法：不會漏報，可能多報 | [11](domains/11-semantic-spec.md)、[18](domains/18-handoff.md) |
| D283 | D270 的 dogfood 統計：服務在資料庫記一張計數表，只記「寫入被拒的原因代碼 × 日期 × 專案」，不記內容；只給平台管理者看，dogfood 結束後可以清掉。其他三項（各種資源建立的數量、Rule 和 Clause 互轉的次數、被改掉的錨點種類）事後從 Git 歷史和 Review 紀錄分析，不另外記 | [26](cross-cutting/26-packaging-migration.md) |
| D284 | 衍生 Scenario 的寫法：最後一個事件沒有改變任何狀態（自我迴圈）時，Then 列收到這個事件的 member 的（沒變的）狀態敘述，也就是 merifold 的「事件效果」，保住 `Given* → When+ → Then+`；title 用最後一個事件的 title，同一個事件有多個案例時加「(k/n)」，識別仍然靠 `@spec:path:` | [11](domains/11-semantic-spec.md) |
| D285 | Feature、Contract 匯出時另外要求的衍生 Scenario，範圍照 [18](domains/18-handoff.md) §2.1 交接的展開規則：範圍內沒刪除的 Rule、Clause 錨定的 Lifecycle、決策表條件引用的 Lifecycle，加上匯出的手寫 Scenario 的 `eventPath` 用到的 Lifecycle；每份 Lifecycle 一個 `.derived.feature` 檔 | [11](domains/11-semantic-spec.md) |
| D286 | Lifecycle 原子改名的引用方：(1) 已軟刪除的 Rule、Clause、Scenario 也一起改寫，復原後仍然有效；這是 D252「刪除時內容不變」的例外，因為改名是不改變意思的機械重構；(2) 引用方的數量不設上限（不能拆批，否則不原子），在工具說明和回應裡寫出改到的檔案數量；(3) 有任何引用方在衝突中時整批拒絕，要人先解決衝突，不套用 D230 的「帶目標版本 revision 就以目標版本改寫」 | [11](domains/11-semantic-spec.md)、[20](cross-cutting/20-storage-identity.md) |
| D287 | Lifecycle 改名的紀錄存在變更集的資料庫紀錄裡：每次改名記 Lifecycle ID、`renames`、改名前後的 `model` digest；Impact 和行為差異（11 §7.6、21 §5）依序套用；變更集 merge 或放棄後隨變更集的紀錄保留。改名紀錄是撰寫過程，不是規格內容，不進 Git | [11](domains/11-semantic-spec.md)、[21](cross-cutting/21-relations.md) |
| D288 | Review 留言串的狀態和阻擋性（補充 D126、D165）：(1) 人可以把 `ready` 退回 `open`，要附一則說明，權限和留言相同；Agent 不能退回人標的 `ready`；(2) 留言串開了之後，發起人或有那個錨點所屬分類定案權限的人可以改阻擋性，改動記在留言串的歷程裡 | [27](cross-cutting/27-review.md) |
| D289 | 修訂 D167：Asset 不算進定案用的分類（和 D249「Asset 不需要核准」一致）。錨定在變更集上的留言串，變更集還改到其他分類時只看那些分類；只改了 Asset 時，照「還沒改到任何分類」的規則看 merge 變更集權限 | [27](cross-cutting/27-review.md) |
| D290 | 修訂 D99、27 §4 的「退回一般流程」：違反系統歸檔條件的留言串不 merge，留在資料庫、標出原因、記進操作紀錄並在 Workbench 提示；每次歸檔重新判斷，原因排除後自動歸檔 | [27](cross-cutting/27-review.md) |
| D291 | D99 的三個歸檔設定現在就放進 Workspace 設定：`review.archive.waitHours`（1–168，預設 24）、`review.archive.offPeakHour`（0–23，UTC 的整點，預設 3）、`review.archive.maxCommitBytes`（256 KiB–8 MiB，預設 1 MiB） | [27](cross-cutting/27-review.md)、[20](cross-cutting/20-storage-identity.md) |
| D292 | 補充 D75：專案管理者和平台管理員可以對任何訊息標記刪除，記進操作紀錄、標出是誰刪的；修改和撤回仍然只限寫的人（人可以處理自己的 Agent 寫的），修改不保留舊版。刪除標記只讓 specdesk 不再顯示，已經寫進 Git 的內容仍在歷史裡 | [27](cross-cutting/27-review.md) |
| D293 | D150 的 mention 寫成訊息旁的結構化欄位 `mentions: [{accountId} \| {roleId}]`，不解析內文；對象不是目前的成員或職責時整則拒絕。訊息會歸檔進 Git，這是永久格式 | [27](cross-cutting/27-review.md) |
| D294 | 29 §8 的專案狀態規則加上「收件匣：讀取、標成已讀」，規則和讀取相同：封存和認證失效時開放，設定中和未初始化時關閉；標成已讀只改個人狀態，不動規格內容。列進狀態規則之後，它不再是 D236 所說「沒有列出的介面」 | [29](cross-cutting/29-platform-accounts.md) |
| D295 | 收件匣的四條規則：(1) 職責在訊息送出當下展開，之後才拿到職責的人收不到舊通知，被拿掉職責的人已收到的照樣留著；(2) 人自己寫的訊息不通知自己，Agent 寫的訊息會通知它的擁有者；(3) Agent token 可以讀擁有者的收件匣，但不能標成已讀；(4) 被移出專案又重新加入的人，看不到加入前的通知 | [27](cross-cutting/27-review.md) |
| D296 | 整合層 lint「只用使用者能無條件發動的事件，走不到 final 的可達狀態」只列成資訊，不屬於 D276 的四種：很多模型本來就要靠系統事件或有條件的事件才走得到 final（2026-12-04） | [11](domains/11-semantic-spec.md) |
| D297 | 補充 D292：留言串歸檔前就被標記刪除（寫的人或管理者）的訊息，歸檔時不寫內文進 Git，只寫已刪除、誰刪的和時間；標記刪除時一併清掉資料庫裡的原文，之後無法從 specdesk 復原內容。已經歸檔的訊息照 D292 只能隱藏（2026-12-04） | [27](cross-cutting/27-review.md) |
| D298 | 補充 D292：管理者也可以標記刪除 Decision，只隱藏說明文字（歸檔前照 D297 清掉）；Decision 的種類、綁定的 digest 和效力（豁免、接受為驗證依據，D278）不變（2026-12-04） | [27](cross-cutting/27-review.md) |
| D299 | 釐清 D287：改名紀錄不進規格分支，但隨變更集的備份保存；`change-set-backup` 每次改名多一行 `Specdesk-Lifecycle-Rename: <JSON>`（Lifecycle ID、`renames`、改名前後的 `model` digest），照備份還原（D184、D208）時一起復原；沒有這行的舊備份照樣讀得到（2026-12-04） | [22](cross-cutting/22-access-approval.md)、[11](domains/11-semantic-spec.md) |
| D300 | Lifecycle 外殼的事件可以標選填的 `interrupt: true`，代表任何一步都可能發生的中斷（例如崩潰、取消）；這種事件不算過渡步驟的一種結果，「過渡步驟只有一種結果」的 lint 不把它算進去（2026-12-04） | [11](domains/11-semantic-spec.md) |
| D301 | Lifecycle 外殼的 `fold.merge` 寫成鏈（a 併進 b、b 又併進 c）時不擋寫入：折疊檢視遞移合併（a 最後落在 c），另外列一個「未完成」診斷提醒作者改寫；形成循環時不產生折疊檢視，只留診斷（2026-12-04） | [11](domains/11-semantic-spec.md) |
| D302 | 補充 D152：影響確認綁定「下游資源 × 確認當時造成影響的上游」。確認之後，同一個變更集改了另一個原本不在確認原因裡、但會影響已確認資源的上游時，系統也為那些資源自動開一串新的影響確認串，只列出這個新上游造成的影響，內容和通知照 D152；merge 前，舊確認不涵蓋這個新原因。不影響已確認資源的修改，確認照樣有效（2026-12-05） | [27](cross-cutting/27-review.md) |
| D303 | 補充 D148、D23：專案設成「核准人必須不是作者」時，影響確認除了 resolve 當下檢查，merge 前也依當下的分類作者（D178）重算；確認的人後來成了確認所涵蓋上游的分類作者時，他的確認不算，要別人重新確認，結果不受確認和寫入的先後影響（2026-12-05） | [27](cross-cutting/27-review.md)、[22](cross-cutting/22-access-approval.md) |

## 2026-12-07（owner 在 Claude Code 對話中確認）

| # | 決定 | 章節 |
| --- | --- | --- |
| D304 | 補充 D234：`@deviltea/merifold` 和 `@deviltea/verdifold` 從 `DevilTea/deviltea-labs` 搬進 specdesk repo 的 `packages/merifold`、`packages/verdifold`，specdesk repo 成為兩個套件日後的開發和維護來源。兩者仍是可以獨立使用、獨立發布的 npm 套件，保留套件名稱、exports 和 subpaths，各自有版本，不能依賴 specdesk app。遷移那一輪不改 API、不加功能。npm 發布入口的切換（Trusted Publisher）和來源 repo 的退役，等遷移 PR 驗收、owner 確認切換方式之後才做，避免兩個 repo 同時是維護或發布入口。specdesk 以 merifold 為相依套件，這點不變 | [26](cross-cutting/26-packaging-migration.md) |
| D305 | merifold 和 verdifold 的分工：Merifold 表達 lifecycle，也就是哪些狀態、事件和轉換是合法的，不為了資料契約把 FSM 擴張成資料運算引擎；Verdifold 表達 decision，依條件選出結果，保留既有的 First Match 和可分析性要求，已經採用的精確數值語意在搬遷時不改。Verdifold 和 specdesk 決策表（D235、D262）的關係沒有決定 | [26](cross-cutting/26-packaging-migration.md) |
| D306 | 接受語意規格之後的發展方向：規格路徑新增「名詞和資料」（有型別的定義，決策表的 domain、公式輸入、Scenario 的數值都引用同一份）和「公式和判斷」（Formula、Predicate 共用一套 Expression，Predicate 是回傳 Boolean 的 Expression，四捨五入和精度寫在公式上，invariant 的內容可以寫成 Predicate，公式只定義一次）；調整條件、例子、驗證三步（決策表引用名詞和公式、數值條件寫成區間；Scenario 的數值綁到名詞、支援例子表；例子和決策表、公式的一致性檢查）；證據分四層並標示（結構正確、例子求值一致、抽樣通過、solver 處理得了的證明，處理不了回報未完成、不放寬）；審查時從結構產生文字和 statement 並排比對，交接的證據帶層級。只在出錯代價高的地方要求正規化，文字 Rule 照樣允許。具體格式、語法、儲存位置和要不要納入哪個階段，由訂單付款案例的 spike 決定，再由 owner 確認；不是第 1 階段的工作項目，不改現有的計畫 | [26](cross-cutting/26-packaging-migration.md) |
| D307 | 共用和組合的分工：能共用的通用格式和分析能力放在套件裡，merifold、verdifold 和新的共用格式之間能共用就共用，不各自定義相容的 schema；SpecDesk 自己的概念（錨點、驗證依據的種類、readiness、Impact、覆蓋、證據層級的標示、留言串）留在 SpecDesk；merifold 不碰資料，事件只用名稱或 ID 引用契約、不求值（維持 D305）；組合在 SpecDesk 做（接上引用、求值、一致性檢查、交接內容）。Expression（名詞和型別、Formula、Predicate）放在新的第三個共用套件，修訂 26 §7.2「先不新增第三個公開套件」 | [26](cross-cutting/26-packaging-migration.md) |
| D308 | merifold、verdifold 和 D307 的新共用套件暫時不發布到 npm，只在 specdesk 使用，保留未來獨立發布的可能。D304 的 npm 發布入口切換（Trusted Publisher）沒有時程，等 owner 決定恢復發布時才做，在那之前兩個 repo 都不發布這些套件；npm 上 merifold 既有的 0.0.0-stage 到 0.2.0 照舊，verdifold 不註冊。D307 的新共用套件在訂單付款 spike 開始時建立，直接在 `packages/` 建成獨立套件；套件名稱仍待討論 | [26](cross-cutting/26-packaging-migration.md) |
| D309 | D19 的語言規則也適用 `packages/`：套件的文件（README、docs）和程式碼註解用台灣繁體中文（2026-12-07） | [26](cross-cutting/26-packaging-migration.md) |
| D310 | merifold、verdifold 和之後的 Expression 合併成一個套件 `packages/bedrock`：名稱 `bedrock`（無 scope）、`private: true`，subpath 用功能名，`bedrock/lifecycle`（原 merifold 根入口）、`bedrock/lifecycle/vue`、`bedrock/lifecycle/schema.json`、`bedrock/decision`（原 verdifold）、`bedrock/expression`。bedrock 只有 specdesk 用，可以改 API，但行為和語意不變（decision 的精確數值語意、lifecycle 的分析結果），呼叫端一起改。修訂 D304（兩個獨立套件、保留名稱、exports 和版本）、D307（Expression 放新的第三個套件，改成放 `bedrock/expression`）、D308（暫時不發布、保留獨立發布，改成 private）（2026-12-07） | [26](cross-cutting/26-packaging-migration.md) |
| D311 | bedrock 的命名和共用規則：共用的型別（`DeepReadonly`、`SourcePath`、`DiagnosticBase`）放在內部的 `src/core`，由各 subpath re-export，不公開 `bedrock/core`；同名或泛用的名稱加模組前綴（例如 `defineLifecycle`、`DecisionDefinition`），已經帶模組領域詞的名稱不改；diagnostic code 和所有字串值不加 namespace、不改，只新增 `DecisionDiagnosticCode` 型別、`DiagnosticCode` 改名 `LifecycleDiagnosticCode`；specdesk 給使用者看的文字（訊息、i18n、MCP 和 HTTP 工具說明）裡的「merifold」改成 Lifecycle 的說法。Diagnostic 的值、budget、快照、圖演算法、結果型別和錯誤類別不合併，理由見 `docs/packages/bedrock-inventory.md`（2026-12-07） | [26](cross-cutting/26-packaging-migration.md) |
| D312 | 採用訂單付款 spike（`docs/research/2026-12-07-order-payment-spike/`）的提案 1–5，回答 26 §8.1 的五個衝突問題：(1) 例子表存成結構化內容，每一列綁到名詞；匯出 Gherkin 時每一列展開成一個 Scenario，維持 D250 不支援表格和 Outline。(2) 決策表的數值條件寫成區間；完整性、重疊和缺口：每個條件獨立的區間用區間掃描，多個輸入互相組合時用 `bedrock/decision` 的 solver；沒有數值條件的表照舊用 D235 的有限 domain 和笛卡兒積上限。(3) 名詞放在定義類 Rule（`definition: true`）的結構化內文，公式和 Predicate 放在一般 Rule 的結構化內文；不新增資源類型（維持 D270）；名稱在同一個 Feature 內不重複，跨 Feature 用 `{{ref}}` 的方式引用；專用的定義資源仍照 D267 在 dogfood 之後決定。(4) invariant 錨點可以連到一個 Predicate；這時 D279 的「Lifecycle 的檢查有完成」換成「Predicate 在例子表上都成立，而且沒有已知矛盾」，顯示時照 D265 寫明實際的層級（例子一致或抽樣通過），不寫「經過檢查」；和 Lifecycle assertion 的直接連結仍照 D261 延到 dogfood 之後。(5) 一致性檢查的診斷：例子和公式、決策表、Lifecycle 不一致是已知矛盾（D276 加一項，照 D265 擋 G2、不擋 merge、可以用 Decision 豁免）；公式求不出值是未完成；solver 不支援的證明是檢查沒有完成；跨層缺口（合規 Predicate 不成立、決策沒有規則處理）是未完成；「抽樣通過」是新的顯示類別，不是 D264 的驗證依據種類，要算依據時照 D264 由人在 review 接受；證據層級和 D264 的依據種類分開標示。格式本身要有版本號，改變等於 Workspace 的 schema 改變（比照 D250）（2026-12-07） | [26](cross-cutting/26-packaging-migration.md)、[11](domains/11-semantic-spec.md)、[plan/phase-1](../plan/phase-1.md) |
| D313 | 名詞和資料現在不擴充實體、關係和 aggregate 邊界：單一 aggregate 內用 record 的 list 加上 sum、篩選和 Predicate；跨 aggregate 的檢查由組合層逐張切成 aggregate 求值。名詞是資料形狀的唯一來源：OpenAPI 的 component schema（16 章）和範例資料的 schema（19 §4）由名詞產生資料形狀的部分，API 和範例資料各自的額外設定放在引用名詞的那一層。等 dogfood 出現「跨 aggregate、又必須在規格裡寫明」的 invariant 時，再加上 `ref` 和 `forall`（2026-12-07） | [26](cross-cutting/26-packaging-migration.md)、[11](domains/11-semantic-spec.md) |
| D314 | 公式在輸入都在宣告範圍內時，算出超出宣告範圍的結果，算已知矛盾：範圍和公式都是權威、彼此衝突（比照 D261），照 D265 擋 G2、不擋 merge、可以豁免。輸入本身超出範圍是例子寫錯，在寫入或驗證時拒絕，照 11 §2 寫入錯誤的原則判斷是哪一種（2026-12-07） | [11](domains/11-semantic-spec.md)、[26](cross-cutting/26-packaging-migration.md) |
| D315 | `bedrock/decision` 的 mutation gate 改成條件式的工作：bedrock 是 private、不發布（D310），verdifold 原本的發布 gate 暫時沒有發布可擋。SpecDesk 開始實際使用 `bedrock/decision`（例如決策表接上它，D312）之前，要先補測試，讓不算 timeout 的 mutation 分數也 ≥ 90%（2026-12-07 是 89.56%，算 timeout 是 90.52%）（2026-12-07） | [26](cross-cutting/26-packaging-migration.md)、[plan/phase-1](../plan/phase-1.md) |
| D316 | specdesk 的 supply-chain 設定：`pnpm-workspace.yaml` 採用 `minimumReleaseAge: 4320`、`trustPolicy: no-downgrade`、`blockExoticSubdeps: true`；`strictDepBuilds` 另開 PR 試，要列出允許 build 的套件並用 CI 驗證；deviltea-labs 的 `shellEmulator` 和 `nanoid` override 不採用（2026-12-07） | [26](cross-cutting/26-packaging-migration.md)、[plan/phase-1](../plan/phase-1.md) |
| D317 | 調和 D313 和 16 章、19 §4：HTTP 介面的路徑、參數、狀態碼、序列化等細節仍以 OpenAPI 為準，16 章原本的分工不變；領域資料的 component schema 由名詞產生、不手改（D313）。19 §4 範例資料的 schema 改成引用名詞，或由名詞產生的 schema，不再只指向手寫的 OpenAPI schema（2026-12-07） | [16](domains/16-api-contract.md)、[19](domains/19-test-cases.md)、[11](domains/11-semantic-spec.md) |
| D318 | 例子表是 Scenario 的結構化形式：一列是一組綁到名詞的值，照樣用 `demonstrates` 指向 Rule。名詞在別的資源（定義類 Rule，D312），所以例子的輸入超出名詞宣告的範圍是 validate 的錯誤，比照 D110 擋 merge，不在寫入時拒絕；這回答 11 §2 在 D314 底下留下的問題。數值區間用 solver 檢查時三種 hit policy 怎麼對應、invariant 錨點連到 Predicate 時「例子表都成立」指哪些例子，這兩項細節延到 W-03 設計時決定，W-03 開工前提出設計給 owner 確認（2026-12-07） | [11](domains/11-semantic-spec.md)、[26](cross-cutting/26-packaging-migration.md)、[plan/phase-1](../plan/phase-1.md) |
| D319 | 修訂 D316 的 `strictDepBuilds`：specdesk 是 `sharedWorkspaceLockfile: false`，pnpm 10.34.4 在這個模式下不執行任何相依套件的 install script，`strictDepBuilds` 和 `onlyBuiltDependencies` 都不生效（`ignoredBuiltDependencies` 只把清單裡的套件從 `pnpm ignored-builds` 的回報濾掉），所以不加 `strictDepBuilds`。改成：審過、不需要執行 script 的套件列在 `pnpm-workspace.yaml` 的 `ignoredBuiltDependencies`（目前 esbuild、vue-demi，每一項用註解寫理由），這份清單是唯一的來源；CI 對 workspace 的每個專案檢查（`pnpm ignored-builds` 加上掃描 node_modules），有 script 卻不在清單裡的套件讓檢查失敗，要先審查再加進清單；清單裡已經沒有任何專案需要的項目也讓檢查失敗。改回共用 lockfile 或升級 pnpm 時，重新評估是否加上 `strictDepBuilds`（pnpm 會原生採用同一份清單）；pnpm 11 改用 `allowBuilds`，升級時檢查要先改格式（2026-12-07） | [26](cross-cutting/26-packaging-migration.md)、[plan/phase-1](../plan/phase-1.md) |

## 既有、可以重用的決策

| 來源 | 內容 |
| --- | --- |
| deviltea-labs Discussion #65 Thread 4 | spec-tool v1 的語意模型（見 [research/spec-tool.md](research/spec-tool.md)） |
| uiux Discussion #491（P1–P8） | 精簡計畫，2026-11-18 接受 |
| uiux Discussion #379 | Git 是必要條件；Git 能做的不做 |
| widget Discussion #12 | widget-core 的節點欄位、有效性、價值契約等（見 [research/widget.md](research/widget.md)） |
