# 01 生命週期

[← 索引](README.md)

## 1. owner 描述的流程〔共識：方向，2026-11-18〕

1. 起點是**粗略的想法和 user story 之類的描述**。
2. 這些內容會被整理成**底層的規格文件**，同時產生**線框草圖**。
3. 開始畫正式 UI 之前有一個**必要步驟**：建立 Design System，包括 DESIGN.md、design tokens、widgets、主題和 viewport。
4. 之後才是正式 UI 規格、審查、~~交接給 Developer Agent 實作~~ 交接：Agent 依工作（實作、測試、審查、撰寫規格）取用規格材料（用詞 2026-12-18 依 D458、D461 改）。實作回報的缺口，會回到前面的階段。

所有撰寫都由人指揮自己的 Agent 透過 MCP 進行；specdesk 本身不執行 Agent（D18）。

**選配模組**（D46）：下面的階段 2b、3、4 屬於 UI 模組，沒啟用 UI 模組時就沒有這些階段，也沒有 G1。例如做 JS library 時，流程就是想法 → 語意規格（可以加上 API 契約、測試案例）→ 審查、核准並 merge → 交接。

## 2. 階段劃分〔共識：D109〕

```text
0. 專案的 G0：repo 遠端和認證；完成前這個專案的其他功能都不能用
                                                  │
                                                  ▼
1. 想法 ──整理──► 2a. 語意規格 ◄──互相修正──► 2b. 線框草圖
                       │                          │
                       │   3. Design System ──────┤  （可以從第 1 階段就開始）
                       │                          ▼
                       │          〔G1〕formal 的 View 只能用 Design System 的 widget
                       │                          │
                       └──────────────► 4. 正式 UI 規格
                                                  │
     2c. 其他規格（API 契約、字典、測試案例、範例資料）和 2a、4 並行
                                                  │
                                                  ▼
                              5. 審查、核准並 merge（變更集 → 長期分支）
                                                  │ 〔G2〕readiness
                                                  ▼
                              6. 交接 → 人指揮的 Agent 取用規格材料
                                                  │ 實作回報：缺口、衝突
                                                  └──► 回到 1、2、3、4
```

每個階段的寫入都發生在變更集裡；任何內容要成為權威，都要經過第 5 階段的核准並 merge（D21、D22，見 [23 Git](cross-cutting/23-git-team-server.md)）。

### 各階段的產出

| 階段 | 產出 | 權威性 |
| --- | --- | --- |
| 1 想法 | 主題：想法簡述、user story 草稿、參考資料（D64）；待確認問題是錨定在主題上的 Review thread（D65） | 非權威草稿 |
| 2a 語意規格 | Story、Feature、Rule、Scenario、~~Contract、Clause~~、名詞（D321、D336）、Lifecycle | 權威（merge 進長期分支後） |
| 2b 線框草圖 | 低保真草圖：`stage: exploration` 的 View，以及連到它們的 Flow（Flow 沒有 `stage`，由 D94 推得） | 非權威 |
| 2c 其他規格 | API 契約（API 模組，D79）、字典（i18n 模組，D53）、測試案例（測試案例模組，D92）、範例資料（核心，D91）；和 2a、4 並行撰寫 | 權威（merge 進長期分支後） |
| 3 Design System | Design System 套件：DESIGN.md、tokens、widgets、主題、viewport 都包在裡面（D33），在 specdesk 之外產製後上傳 | 權威（切換 Design System 版本的變更集 merge 進長期分支後） |
| 4 正式 UI 規格 | 正式 View（`purpose`、`realizes`、`behaviors`、Variant 樹）和 Flow（D104、D108） | 權威（merge 進長期分支後） |
| 5 審查、核准並 merge | Review thread、跟著留言串歸檔的 Decision、squash 後的 merge commit（D76、D86）；渲染證據是衍生資料，不進 Git（D61） | 審查紀錄；核准由 specdesk 的 merge 表達，記錄在 Git 歷史 |
| 6 交接 | Implementation Context、測試依據（D93）、Issue 草稿 | 衍生（不另外存權威） |

## 3. 關卡〔共識：D109〕

| 關卡 | 位置 | 條件 | 為什麼 |
| --- | --- | --- | --- |
| G0 | 建立專案時 | 專案管理者設定好 repo 遠端和認證，服務 clone 完成就算通過（D25、D117、D181，見 [23 Git](cross-cutting/23-git-team-server.md)、[29](cross-cutting/29-platform-accounts.md)）；接著用初始化變更集完成初始化流程（D56，見 [20](cross-cutting/20-storage-identity.md)） | 所有寫入都要落在變更集、經過 merge，沒有 repo 就無法運作 |
| G1（UI 模組） | 任何 `stage: formal` 的 View | 只能使用所屬 ~~Partition~~ 應用的 Design System 的 widget；那個 Design System 的目前版本要通過 manifest 驗證，而且所有範例都能渲染（D38、D52）；根節點的內建 `View` 不受限制〔共識：D579〕（2026-12-19 由 D475 修訂：Partition 改成應用）。寫入時只產生診斷，merge 時才擋（D81）。應用還沒有任何正式 View 時不檢查它的 Design System，不擋 merge（D549） | 正式 View 的 widget 必須來自 Design System。沒有它，畫出來的就只是草圖 |
| 核准、merge | 變更集 → 長期分支；長期分支 → 長期分支（分支合併，D83） | 由人執行，通過合併前的限制（見 [22 核准](cross-cutting/22-access-approval.md)） | 權威只來自 merge，確保人看過 Agent 寫的內容（D22）；核准和 merge 是兩個動作（D124） |
| G2 | 正式交付之前 | 見下方「G2」（D84） | 交給 Developer Agent 的必須是一致、完整的規格 |
| （轉正） | 草圖 → 正式 UI | Agent 在變更集裡執行原子轉正（D63），只在資料完整性出問題時拒絕；merge 時由人審查，轉正的草圖上不能有開著的留言串（D94，見 [12](domains/12-wireframes.md) §3.1） | 權威只來自 merge；轉正後的 View 必須遵守 G1 |

**G1 是不變式**〔共識：D81〕：

- 「建立正式 View」和「草圖轉正」會被擋，都只是這條不變式的結果，不是另外的規則。
- **寫入時不擋**：變更集裡出現違反時，寫入照樣進行，只產生診斷。Agent 分好幾步修改時，中間狀態可以暫時違反。
- **merge 時擋**：合併前的限制要求沒有任何 G1 違反（見 [22](cross-cutting/22-access-approval.md) §3），所以已 merge 的內容永遠符合 G1。
- **切換 Design System 版本**：新版本刪掉或改名 widget 時，切換照樣寫入，受影響的正式 View 列在驗證報告裡；要在同一個變更集修好才能 merge。代價是大幅改版時，這個變更集會比較大。

**G2**〔共識：D84〕：

- **交接讀哪裡**：正式交接讀取呼叫時指定的長期分支或 tag，沒有預設值，因為各團隊的分支模型不同（D83）。從變更集產生的交接是預覽，標明「未核准」。
- **檢查項目**（只檢查已啟用的模組）：
  - 2026-12-18 由 D472 修訂：G2 照問題的級別列（[21](cross-cutting/21-relations.md) §4「問題的分級」）：A、B 級擋；C 級（已知矛盾）擋，可以豁免；D 級只建議；E 級（覆蓋缺口）預設不擋，每一種都可以由 Workspace 設定改成擋；F 級（交付條件）在交接範圍內擋；資訊不列。下表各項的級別各自註明〔共識：D472〕。

  | 項目 | 適用的模組 |
  | --- | --- |
  | 範圍內沒有開著的阻擋性留言串：錨定在交接範圍內資源上的（定義見 [27](cross-cutting/27-review.md) §3，D126） | 核心 |
  | 沒有失效的關聯，也沒有指向已軟刪除資源的關聯（D58、D110） | 核心 |
  | 範圍內沒有 merge 本來就會擋的其他驗證錯誤：引用的目標種類不對、內容不合 schema 等（已 merge 的內容通常已由合併前限制保證，只有繞過 specdesk 直接改檔案時才會出現，見 [22](cross-cutting/22-access-approval.md) §3；D393） | 核心 |
  | 正式證據是最新的：擷取時的渲染輸入都沒有改變（D159，見 [14](domains/14-ui-spec.md) §4）（2026-12-18 由 D472 修訂：正式證據過期是 E 級，預設不擋，可以由 Workspace 設定改成擋；從來沒有擷取過的也一樣，由同一個設定決定，D549） | UI |
  | 沒有違反 G1 的 View（已 merge 的內容通常已由 D81 保證，只有繞過 specdesk 直接改檔案時才會出現，見 [23](cross-cutting/23-git-team-server.md) §4） | UI |
  | 範圍內的 Flow 只能連到正式 View（D94）（F 級，D472） | UI |
  | 正式 View 的 i18n 欄位都用 key，而且 key 都在所屬 ~~Partition 字典~~ 應用的某一份字典的預設 Locale 裡（D49、D53、D160；2026-12-19 由 D475 修訂：Partition 改成應用，一個應用可以用多份字典）（直接寫文字是 F 級，key 不在字典裡是 B 級，D472） | UI 加 i18n |
  | i18n 的變數（manifest 宣告 ICU MessageFormat 時）：用了沒宣告的變數、`select` 分支不是 enum 值、`plural` 綁非數值名詞是 B 級；語系漏了宣告的變數、`select` 沒涵蓋 enum 值又沒有 `other` 是 C 級（2026-12-18，D470、D472，見 [15](domains/15-i18n.md)） | UI 加 i18n |
  | 其他 Locale 沒有缺少翻譯；是否列為阻擋條件，由 Workspace 設定決定，預設只提示（D160，見 [15](domains/15-i18n.md) §4）（E 級，D472） | UI 加 i18n |
  | 需求覆蓋：範圍內每條 Rule 都有 View 實現它，或標示「不需要 UI」；~~標成領域定義（`definition: true`）的 Rule 不算（D280）~~ 領域定義是名詞節點，不是 Rule（D321）。uiux 的 `dogfood:check` 已經有這項檢查；~~多個 Partition 時怎麼表達「不需要 UI」，第 2 階段開工前設計（D334）~~ 多個應用時的寫法見下面「不需要 UI」（D407；2026-12-19 由 D475 修訂：Partition 改成應用）（2026-12-18 由 D472 修訂：UI 需求覆蓋是 E 級，預設不擋，可以由 Workspace 設定改成擋） | UI |
  | UI 的結果和狀態都有畫面：View 呼叫的操作的每個結果、Variant 提到的 member 的可達狀態都有畫面（2026-12-18，D469；E 級，預設不擋，可以由 Workspace 設定改成擋，D472，見 [14](domains/14-ui-spec.md)） | UI |
  | 測試依據覆蓋：範圍內每條 Rule~~、Clause~~ 至少有一個被接受的驗證依據，回報依據的種類：Scenario 示範、測試案例驗證、通過檢查器的決策表、Lifecycle 檢查通過的 invariant 錨點、人在 review 接受的其他依據（D264，見 [11](domains/11-semantic-spec.md) §6）；permission Rule 的事件可達不算；~~標成領域定義的 Rule 不算（D267、D280）~~ 名詞節點不在覆蓋的單位裡（D321）；是否列為阻擋條件，由 Workspace 設定決定，預設不阻擋（D90、D242） | 核心；測試案例模組啟用時也算入測試案例 |
  | Lifecycle 和決策表的檢查結果分成四種（D265，見 [11](domains/11-semantic-spec.md) §7.4）：已知矛盾（例如決策表在 unique 下的矛盾、必要 assertion 的 FAIL）列為阻擋，人可以用綁定節點 digest 的 Decision 豁免；未完成和檢查沒有完成只列進 `advisory`，不阻擋（D241）；覆蓋缺口照上一項；引用的目標不存在照上面「失效的關聯」那一項（見 [18](domains/18-handoff.md) §2.1）（2026-12-18 由 D472 修訂：不只 Lifecycle 和決策表，所有已知矛盾（C 級）都列為阻擋、可以豁免，包括操作、例子表的結果和 after、Flow 走不通、Variant 的範例資料不符合 `represents`；D 級只列 `advisory`） | 核心 |

- **怎麼擋**：Implementation Context 一律可以產生，附上 `readiness`，讓人和 ~~Developer Agent~~ Agent（用詞 2026-12-18 依 D461 改）看到哪些地方還沒準備好。有阻擋項目時，拒絕執行正式交付的動作，例如 `prepare_work_items` 產生 Issue 草稿。
- **「不需要 UI」**是 Rule 上的欄位，由 Agent 設定，merge 時由人審查。~~多個 Partition 時的寫法（例如把需求正向分配到 Partition）在第 2 階段 UI 模組開工前設計，在那之前照這一條〔時機已定：D334〕。~~ 2026-12-14 定下多個 Partition 時的寫法：由 Feature 宣告它在哪些 Partition 需要 UI，底下的 Rule 沿用，個別 Rule 可以改寫，包括「都不需要」；每個被分配到的 Partition 都要有 View 實現才算覆蓋。實作在第 2 階段，在那之前照這一條〔共識：D407〕。2026-12-19 由 D475 修訂：上面的 Partition 都改成應用，由 Feature 宣告它在哪些應用需要 UI，每個被分配到的應用都要有 View 實現才算覆蓋〔共識：D475〕。
  - 怎麼算〔共識：D549〕：只看正式 View。只有 Flow 或草圖實現的不算；只在某個 Variant 或某個 widget 上實現的算。View 標明實現整個 Feature，不代表底下每條 Rule 都有 UI，每條 Rule 要各自標。Feature 沒有寫哪些應用需要 UI 時，底下的 Rule 算還沒有覆蓋。
  - Rule 的 `uiNotNeeded` 和「都不需要」的分配兩種寫法都可以，意思相同；第 2 階段設計欄位時再決定要不要合成一種〔共識：D549〕。
  - D336 之後原本的 Clause 也是 Rule：介面 Feature 的 Rule（例如 CLI、檔案格式）在 D334 的設計完成之前標「不需要 UI」，這是寫進 skill 的撰寫指引（P1-29、W-03j），不是機械檢查的規則〔共識：D336〕。

## 4. 這不是瀑布〔共識：交接文件〕

- 各階段可以並行。例如 Design System 可以在想法階段就開始；語意規格和草圖也會互相修正。
- 任何階段都可以回到前面。例如實作時發現缺口，就回到語意規格補 Rule。
- 關卡只擋「進入權威狀態」，不擋探索。草圖永遠可以畫。

## 5. 既有專案導入〔共識：D137〕

已經有程式碼和畫面的產品，導入時不設特別模式，沿用一般流程，只是起點不同：

| 步驟 | 做法 | 依據 |
| --- | --- | --- |
| 建立專案 | 和全新專案一樣：專案的 G0、初始化變更集 | [29](cross-cutting/29-platform-accounts.md) §6 |
| 接上既有資產 | 把現有元件庫包成 Design System 套件上傳；從既有檔案一次匯入字典；既有 OpenAPI 用整份取代寫入 | [13](domains/13-design-system.md)、[20](cross-cutting/20-storage-identity.md) §6、D79 |
| 補現況規格 | 依 Feature 分批開變更集；Agent 從程式碼整理語意規格，不需要先有主題；現有畫面直接建成正式 View，不經過草圖 | D63 |
| 對照實際產品 | 可以選擇在 View 上引用實際產品的截圖，和渲染證據並排對照；不是必要條件 | [20](cross-cutting/20-storage-identity.md) §8 |
| 審查和 merge | 照核准規則。預設每個分類 1 位核准人，而且可以核准自己的變更，一個人有各分類的核准權限就能核准整批；團隊規則較嚴時，可以先用設定變更集暫時放寬 | D124、D23 |
| 找缺口、打基準 | 用 G2 的 readiness 找還沒補齊的地方；補齊後打一個 release tag 當基準，之後就是日常使用 | §3、[28](cross-cutting/28-release-snapshot.md) |

## 6. 問題紀錄

- ~~「想法」和「語意規格」之間的界線~~：Agent 在變更集裡建立 Story 節點，用 `derivedFrom` 指向主題，merge 後成為權威（D63，見 [10](domains/10-ideas.md) §4）。
- 〔時機已定：D116〕每個階段在 Workbench 上要有什麼畫面？各區塊做 UI 時決定（D116）；語意規格的畫面已經先決定（D142，見 [11](domains/11-semantic-spec.md) §6）。
