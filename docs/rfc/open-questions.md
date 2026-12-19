# 待討論的問題

[← 索引](README.md)

依建議的討論順序排列。每一題都連到所屬章節，討論有結論後移到 [decisions.md](decisions.md)。

## A. 整體形狀

| # | 問題 | 章節 |
| --- | --- | --- |
| A1 | ~~階段劃分和關卡（G1、G2、轉正）是否符合你的想像~~：維持現有架構，新增 2c 其他規格（D109） | [01](01-lifecycle.md) |
| A2 | ~~G1 擋的是「建立正式 View」還是「草圖轉正」~~：G1 是不變式，寫入時只產生診斷，merge 時必須沒有違反（D81） | [01](01-lifecycle.md) |
| A3 | ~~區塊劃分是否正確，有沒有遺漏或多餘~~：Asset 歸 20（D31），17 拆開（D32）；i18n 是選配模組（D46），想法和草圖不合併（D64） | [02](02-domain-map.md) |
| A4 | ~~想法轉正和草圖轉正要保留 Proposal~~：不使用 Proposal，轉正是變更集裡的原子操作（D63） | [01](01-lifecycle.md)、[22](cross-cutting/22-access-approval.md) |
| A5 | ~~G2 要不要加上「交接只讀目標分支上已 merge 的內容」和「需求覆蓋」~~：正式交接讀指定的長期分支或 tag，G2 的檢查項目見 D84；分支模型見 D83 | [01](01-lifecycle.md) |
| A6 | ~~模組的預設啟用組合、模組之間的依賴，以及停用模組時既有資料怎麼處理~~：預設只有核心，沒有硬性依賴，停用時資料保留、隱藏、唯讀（D82） | [02](02-domain-map.md) |

## B. Design System 和 i18n（影響最大）

| # | 問題 | 章節 |
| --- | --- | --- |
| B1 | ~~tokens 在 Design System 套件 manifest 裡的格式~~：DTCG 2025.10（D40） | [13](domains/13-design-system.md) |
| B2 | ~~一個 Workspace 能有幾套 Design System~~：可以有多個，每個 Partition 最多指定一個（D52，修訂 D37）（2026-12-19 由 D475 改成每個應用） | [13](domains/13-design-system.md) |
| B3 | ~~viewport 和主題搬進 Design System~~：定義放進 Design System 套件（D33），正式證據的渲染情境由各 Partition 選用（D52）（2026-12-19 由 D475 改成各應用） | [13](domains/13-design-system.md) |
| B4 | ~~G1 的「可用」條件~~：目前使用的 Design System 版本通過 manifest 驗證，而且所有範例都能渲染（D38；D52 改成以 Partition 為單位）（2026-12-19 由 D475 改成以應用為單位） | [13](domains/13-design-system.md) |
| B5 | ~~還需要「複製元件到產品」的指令嗎~~：不再提供（D39） | [13](domains/13-design-system.md) |
| B6 | ~~i18n 字典由誰管、放在哪裡~~：由 specdesk 管理（D45），資料模型見 D53。原本的選項：工具用中立格式，或直接讀寫產品的字典檔，或完全不碰（傾向後者的第二項：讀寫產品字典檔）。結論也會決定 i18n 是否改成跨區塊機制（A3）。注意：讀寫產品字典檔和「變更集只能改 Workspace 目錄」衝突 | [15](domains/15-i18n.md) |
| B7 | ~~renderer 要不要把框架的 missing 事件回報給工具~~：做成選用能力（D48） | [15](domains/15-i18n.md) |
| B8 | ~~草圖轉正時，要不要由 Agent 把文字抽成 i18n key~~：要，正式 View 的 i18n 欄位必須用 key（D49） | [15](domains/15-i18n.md) |
| B9 | ~~Design System 套件的封裝格式和 export interface 的基礎~~：npm tarball 加靜態 manifest，以 Adapter Contract 修訂（D41） | [13](domains/13-design-system.md) |
| B10 | ~~Design System 套件存在哪裡~~：存進 Workspace，只保留目前引用的版本（D42；D52 修訂成保留所有被 Design System 引用的版本） | [13](domains/13-design-system.md) |
| B11 | ~~tokens、主題、DESIGN.md、viewport 放在 kit 裡，還是由 specdesk 管理~~：都放在 Design System 套件裡（D33） | [13](domains/13-design-system.md) |
| B12 | ~~上傳的 Design System 套件程式碼怎麼和 Workbench 隔離~~：同一個主機上用 opaque origin、CSP 和不靠 cookie 的預覽資源隔離（D101） | [13](domains/13-design-system.md) |
| B13 | ~~外部唯讀字串來源~~：第一版不做，已列入 [backlog](backlog.md)（D45） | [15](domains/15-i18n.md) |
| B14 | ~~交給 renderer 的字典只有目前的 Locale，還是同時給預設 Locale~~：所屬 Partition 字典的所有 Locale（D102）（2026-12-19 由 D475 改成所屬應用使用的字典） | [15](domains/15-i18n.md) |
| B15 | ~~未來是否讓每個使用端指定自己的 Design System~~：每個 Partition 最多指定一個 Design System（D51、D52）（2026-12-19 由 D475 改成每個應用） | [13](domains/13-design-system.md)、[15](domains/15-i18n.md) |

## C. 前段流程

| # | 問題 | 章節 |
| --- | --- | --- |
| C1 | ~~想法要不要獨立成區塊，還是和草圖主題合併~~：主題是核心的獨立資源，草圖屬於 Partition（D64）（2026-12-19 由 D475 改成草圖屬於應用） | [10](domains/10-ideas.md) |
| C2 | ~~待確認問題用獨立清單，還是 Review thread~~：用錨定在主題上的 Review thread（D65） | [10](domains/10-ideas.md) |
| C3 | ~~Gherkin 要不要支援中文關鍵字~~：內部不帶語言，匯出時選擇（D66） | [11](domains/11-semantic-spec.md) |
| C4 | ~~語意節點撰寫工具的粒度~~：批次寫入工具加上聚焦的讀取工具（D67） | [11](domains/11-semantic-spec.md) |
| C5 | ~~草圖要不要支援 Variant（建議要）~~：支援（D68） | [12](domains/12-wireframes.md) |
| C6 | ~~草圖轉正的 edge case~~（D94）：找不到對應 widget、部分轉正、Variant 和 Flow 一起轉正、被換掉的 widget 上的留言、抽出的 key 衝突、Partition 沒有可用的 Design System、並行修改（2026-12-19 由 D475 把 Partition 改成應用） | [12](domains/12-wireframes.md) |

## D. 正式規格、審查、交接、API

| # | 問題 | 章節 |
| --- | --- | --- |
| D1 | ~~View Spec 哪些欄位屬於 UI、哪些是語意 Rule~~：用 dogfood 資料分類後，訂出歸屬原則和 View Spec 的新結構（D103–D105） | [14](domains/14-ui-spec.md) |
| D2 | ~~語意節點需不需要決策紀錄~~：Decision 跟著留言串歸檔，可以錨定在任何資源上（D76） | [27](cross-cutting/27-review.md) |
| D3 | ~~Widget 能力描述要不要由 Design System 提供 catalog sidecar~~：由 Design System 套件的 widget catalog 提供（D34） | [18](domains/18-handoff.md) |
| D4 | ~~交接要保留 bundle 檔，還是只走 MCP~~：不保留檔案形式，API 輸出整包（D78） | [18](domains/18-handoff.md) |
| D5 | ~~OpenAPI 文件由 MCP 寫入，還是直接編輯檔案~~：只透過 MCP 寫入（D79） | [16](domains/16-api-contract.md) |
| D6 | ~~其他協定（GraphQL、gRPC、事件）要不要預留位置~~：預留 kind 和通用引用，第一版只做 OpenAPI（D80） | [16](domains/16-api-contract.md) |
| D7 | ~~程式碼優先的 OpenAPI 外部來源~~：第一版不做，已列入 [backlog](backlog.md)（D79） | [16](domains/16-api-contract.md) |

## E. 跨區塊機制

| # | 問題 | 章節 |
| --- | --- | --- |
| E1 | ~~關聯一律存在來源資源上、關係詞彙是否合適~~：原則照原案，區分關聯和結構性引用，關係詞彙固定為九種（D95）（2026-12-18 由 D463 改成七種） | [21](cross-cutting/21-relations.md) |
| E2 | ~~「已核准」等於進入預設分支是否足夠~~：改成由 specdesk 的 merge 表達核准（D22） | [22](cross-cutting/22-access-approval.md) |
| E3 | ~~第一版是否只支援一個工作分支~~：改成多個變更集，各有目標分支（D21） | [23](cross-cutting/23-git-team-server.md) |
| E4 | ~~要不要提供不含 Playwright 的精簡映像~~：第一版只提供完整映像，精簡映像列入 backlog（D96） | [25](cross-cutting/25-deployment.md) |
| E5 | ~~CLI 名稱~~：`specdesk`，npm 套件發佈成沒有 scope 的 `specdesk`（D88） | [20](cross-cutting/20-storage-identity.md)、[26](cross-cutting/26-packaging-migration.md) |
| E6 | ~~新 repo 的建立時機~~：已在 2026-11-18 建立（D16、D17） | [26](cross-cutting/26-packaging-migration.md) |
| E7 | ~~Workspace 資料夾的預設名稱~~：`.specdesk/`（D89） | [20](cross-cutting/20-storage-identity.md) |
| E8 | ~~Agent credential 是否綁定一位人類擁有者，權限不超過擁有者~~：名冊上只有人；token 掛在擁有者底下，權限最多等於擁有者，分成 Agent token 和個人 token（D85） | [22](cross-cutting/22-access-approval.md) |
| E9 | ~~Review 留言存在哪裡：跟著內容所在的分支、存在服務端、或存在服務管理的專用 Git ref（傾向最後一項，建議單獨討論）~~：進行中存在資料庫，定案後定期自動歸檔進 Git（D73、D74） | [27](cross-cutting/27-review.md)、[23](cross-cutting/23-git-team-server.md) |
| E10 | ~~變更集 merge 的方式~~：squash 成一個 commit（D86）；分支合併一律產生 merge commit（D83） | [23](cross-cutting/23-git-team-server.md) |
| E11 | ~~尚未 merge 的變更集要不要 push 到遠端備份~~：要，優先用自訂 ref，可以還原（D87） | [23](cross-cutting/23-git-team-server.md) |
| E12 | ~~要不要新增變更集層級的審查錨點 `{changeSetId}`~~：新增（D77） | [27](cross-cutting/27-review.md) |
| E13 | ~~已軟刪除、而且沒有任何引用的資源，要不要、何時可以永久清除~~：第一版不做，列入 backlog（D97） | [20](cross-cutting/20-storage-identity.md) |
| E14 | ~~快照的大小上限和截圖壓縮方式；快照輸出要不要也提供成 API；要不要提供 CI 範本~~：不設硬上限、預設 WebP、提供 API 和 Workbench 下載、文件提供 CI 範例（D98） | [28](cross-cutting/28-release-snapshot.md) |
| E15 | ~~歸檔的預設批次間隔和等待時間~~：每天一次、等待 24 小時（D99） | [27](cross-cutting/27-review.md) |

## F. 測試案例（選配模組）與範例資料

| # | 問題 | 章節 |
| --- | --- | --- |
| F1 | ~~Scenario 和測試案例的關係，怎麼避免同一件事寫兩次~~：測試案例只引用 Scenario 和 Flow，不複製內容（D92） | [19](domains/19-test-cases.md) |
| F2 | ~~手動測試的執行紀錄存在哪裡~~：不做，specdesk 只提供測試依據（D90） | [19](domains/19-test-cases.md) |
| F3 | ~~由人在 Workbench 記錄手動測試結果，是否作為 D9 的例外~~：不做（D90） | [19](domains/19-test-cases.md) |
| F4 | ~~支援哪些測試報告格式、要不要標示不穩定的測試~~：不做（D90） | [19](domains/19-test-cases.md) |
